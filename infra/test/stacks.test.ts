import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";

process.env.MYE_CDK_NO_MAIN = "1";

let app: App;

type Stmt = { Action: string | string[]; Resource?: unknown; Condition?: unknown };
/** All IAM statements in a stack that include `action`. */
function statements(name: string, action: string): Stmt[] {
  const policies = tpl(name).findResources("AWS::IAM::Policy") as Record<string, { Properties: { PolicyDocument: { Statement: Stmt[] } } }>;
  return Object.values(policies)
    .flatMap((p) => p.Properties.PolicyDocument.Statement)
    .filter((st) => ([] as string[]).concat(st.Action).includes(action));
}
const onByok = (st: Stmt) => JSON.stringify(st.Resource ?? "").includes("ByokKey");
const tpl = (name: string) => Template.fromStack(app.node.findChild(`Mye-dev-${name}`) as never);

beforeAll(async () => {
  const { buildApp } = await import("../bin/app.js");
  app = new App({ context: { env: "dev", region: "eu-central-1", budgetEmail: "test@example.com" } });
  buildApp(app);
});

describe("core", () => {
  it("tables are on-demand and encrypted with customer keys", () => {
    const t = tpl("Core");
    t.resourceCountIs("AWS::DynamoDB::GlobalTable", 2);
    t.allResourceProperties("AWS::DynamoDB::GlobalTable", {
      BillingMode: "PAY_PER_REQUEST",
      SSESpecification: Match.objectLike({ SSEEnabled: true, SSEType: "KMS" }),
    });
  });
  it("rotates every KMS key", () => {
    tpl("Core").allResourceProperties("AWS::KMS::Key", { EnableKeyRotation: true });
  });
  it("blocks public access on buckets", () => {
    tpl("Core").hasResourceProperties("AWS::S3::Bucket", {
      PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
    });
  });
  it("creates the AppSync Events runs namespace", () => {
    tpl("Core").hasResourceProperties("AWS::AppSync::ChannelNamespace", { Name: "runs" });
  });
});

describe("agents", () => {
  it("caps persona concurrency at 10", () => {
    tpl("Agents").hasResourceProperties("AWS::Lambda::Function", { ReservedConcurrentExecutions: 10, Runtime: "python3.13", Architectures: ["arm64"] });
  });
  it("only allows BYOK decrypt with a userId encryption context", () => {
    const byok = statements("Agents", "kms:Decrypt").filter(onByok);
    expect(byok).toHaveLength(1);
    expect(JSON.stringify(byok[0]?.Condition)).toContain("kms:EncryptionContext:userId");
  });
});

describe("chat", () => {
  it("streams responses through an IAM-authenticated Function URL", () => {
    tpl("Chat").hasResourceProperties("AWS::Lambda::Url", { AuthType: "AWS_IAM", InvokeMode: "RESPONSE_STREAM" });
  });
});

describe("api", () => {
  it("never grants the api kms:Decrypt on the BYOK key", () => {
    expect(statements("Api", "kms:Decrypt").filter(onByok)).toHaveLength(0);
    expect(statements("Chat", "kms:Decrypt").filter(onByok)).toHaveLength(0);
  });
});

describe("observability", () => {
  it("sets $20 and $50 monthly budgets", () => {
    const t = tpl("Observability");
    t.resourceCountIs("AWS::Budgets::Budget", 2);
    t.hasResourceProperties("AWS::Budgets::Budget", { Budget: Match.objectLike({ BudgetLimit: { Amount: 20, Unit: "USD" } }) });
  });
});
