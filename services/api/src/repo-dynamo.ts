import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
  type TransactWriteCommandInput,
} from "@aws-sdk/lib-dynamodb";
import { ConflictError, type Repo } from "./repo.js";
import type { Idea, Stage, StoredVersion, VersionSummary } from "./types.js";

// Key layout (docs/architecture.md → app table):
//   USER#u  / IDEA#i                 idea
//   IDEA#i  / V#000012               report snapshot + summary
//   IDEA#i  / PATCH#000012#<author>  applied patch
const pad = (n: number) => String(n).padStart(6, "0");
const MAX_ITEM_BYTES = 300_000; // DynamoDB item limit is 400 KB; leave headroom

export class DynamoRepo implements Repo {
  private readonly db: DynamoDBDocumentClient;
  constructor(
    private readonly table: string,
    client = new DynamoDBClient({}),
  ) {
    this.db = DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } });
  }

  async createIdea(idea: Idea) {
    await this.db.send(
      new PutCommand({ TableName: this.table, Item: { PK: `USER#${idea.userId}`, SK: `IDEA#${idea.id}`, ...idea }, ConditionExpression: "attribute_not_exists(PK)" }),
    );
  }

  async getIdea(userId: string, ideaId: string) {
    const r = await this.db.send(new GetCommand({ TableName: this.table, Key: { PK: `USER#${userId}`, SK: `IDEA#${ideaId}` } }));
    return r.Item ? strip<Idea>(r.Item) : null;
  }

  async listIdeas(userId: string) {
    const r = await this.db.send(
      new QueryCommand({ TableName: this.table, KeyConditionExpression: "PK = :p AND begins_with(SK, :s)", ExpressionAttributeValues: { ":p": `USER#${userId}`, ":s": "IDEA#" } }),
    );
    return (r.Items ?? []).map((i) => strip<Idea>(i));
  }

  async setStage(userId: string, ideaId: string, stage: Stage) {
    await this.db.send(
      new UpdateCommand({ TableName: this.table, Key: { PK: `USER#${userId}`, SK: `IDEA#${ideaId}` }, UpdateExpression: "SET stage = :s", ExpressionAttributeValues: { ":s": stage } }),
    );
  }

  async appendVersion(userId: string, ideaId: string, v: StoredVersion) {
    const n = v.summary.version;
    const item = { PK: `IDEA#${ideaId}`, SK: `V#${pad(n)}`, report: v.report, summary: v.summary };
    if (JSON.stringify(item).length > MAX_ITEM_BYTES) {
      // Offload to S3 is specified in architecture.md but not built yet; fail loudly rather than truncate.
      throw new Error(`report v${n} exceeds ${MAX_ITEM_BYTES} bytes; S3 offload not implemented`);
    }
    const items: NonNullable<TransactWriteCommandInput["TransactItems"]> = [
      { Put: { TableName: this.table, Item: item, ConditionExpression: "attribute_not_exists(PK)" } },
      {
        Update: {
          TableName: this.table,
          Key: { PK: `USER#${userId}`, SK: `IDEA#${ideaId}` },
          UpdateExpression: "SET currentVersion = :n",
          ConditionExpression: "currentVersion = :base",
          ExpressionAttributeValues: { ":n": n, ":base": n - 1 },
        },
      },
    ];
    if (v.patch) items.push({ Put: { TableName: this.table, Item: { PK: `IDEA#${ideaId}`, SK: `PATCH#${pad(n)}#${v.patch.author.id}`, patch: v.patch } } });
    try {
      await this.db.send(new TransactWriteCommand({ TransactItems: items }));
    } catch (e) {
      if ((e as { name?: string }).name === "TransactionCanceledException") throw new ConflictError(`version ${n} conflicts`);
      throw e;
    }
  }

  async getVersion(ideaId: string, version: number) {
    const r = await this.db.send(new GetCommand({ TableName: this.table, Key: { PK: `IDEA#${ideaId}`, SK: `V#${pad(version)}` } }));
    return r.Item ? ({ report: r.Item.report, summary: r.Item.summary } as StoredVersion) : null;
  }

  async listVersions(ideaId: string) {
    const r = await this.db.send(
      new QueryCommand({
        TableName: this.table,
        KeyConditionExpression: "PK = :p AND begins_with(SK, :s)",
        ExpressionAttributeValues: { ":p": `IDEA#${ideaId}`, ":s": "V#" },
        ProjectionExpression: "summary",
      }),
    );
    return (r.Items ?? []).map((i) => i.summary as VersionSummary);
  }
}

function strip<T>(item: Record<string, unknown>): T {
  const { PK: _pk, SK: _sk, ...rest } = item;
  return rest as T;
}
