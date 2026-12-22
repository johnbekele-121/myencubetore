import * as fs from "node:fs";
import { Duration, Stack, type StackProps } from "aws-cdk-lib";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as iam from "aws-cdk-lib/aws-iam";
import * as logs from "aws-cdk-lib/aws-logs";
import * as sfn from "aws-cdk-lib/aws-stepfunctions";
import type { Construct } from "constructs";
import { ASSETS } from "./config.js";
import { codeFrom } from "./assets.js";
import { baseEnv, fn, grantBedrockClaude, grantPublishRuns } from "./lambda-defaults.js";
import type { ServiceRefs } from "./types.js";

export interface AgentsStackProps extends StackProps {
  refs: ServiceRefs;
  /** The api Lambda that validates and applies ReportPatch proposals. */
  applyPatchFn: lambda.IFunction;
}

/** Python persona workers + the due-diligence pipeline (Step Functions waves). */
export class AgentsStack extends Stack {
  readonly personaFn: lambda.Function;
  readonly pipeline: sfn.StateMachine;

  constructor(scope: Construct, id: string, props: AgentsStackProps) {
    super(scope, id, props);
    const r = props.refs;

    this.personaFn = fn(this, "Persona", {
      runtime: lambda.Runtime.PYTHON_3_13,
      handler: ASSETS.persona.handler,
      code: codeFrom(this, ASSETS.persona.dir, "python"),
      memorySize: 1024,
      timeout: Duration.minutes(10),
      // Cost guardrail: a runaway loop can't fan out past 10 concurrent personas.
      reservedConcurrentExecutions: 10,
      environment: {
        ...baseEnv(r),
        GRAPH_TABLE: r.graphTable.tableName,
        SOURCES_BUCKET: r.sourcesBucket.bucketName,
        ENGINE_FN: r.engineFn.functionName,
        BYOK_KEY_ID: r.byokKey.keyId,
        MYE_DAILY_TOKEN_BUDGET: "2000000",
      },
    });
    r.appTable.grantReadWriteData(this.personaFn); // runs, events, BYOK ciphertext (read)
    r.graphTable.grantReadData(this.personaFn); // builder graph: read-only for agents
    r.sourcesBucket.grantReadWrite(this.personaFn);
    r.engineFn.grantInvoke(this.personaFn);
    grantPublishRuns(r, this.personaFn);
    grantBedrockClaude(this, this.personaFn);
    // Only this role can decrypt BYOK keys, and only with a userId encryption context (ADR-0007).
    this.personaFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["kms:Decrypt"],
        resources: [r.byokKey.keyArn],
        conditions: { Null: { "kms:EncryptionContext:userId": "false" } },
      }),
    );
    this.personaFn.addToRolePolicy(
      new iam.PolicyStatement({ actions: ["cloudwatch:PutMetricData"], resources: ["*"], conditions: { StringEquals: { "cloudwatch:namespace": "Mye" } } }),
    );

    const substitutions = {
      PersonaFunctionArn: this.personaFn.functionArn,
      ApplyPatchFunctionArn: props.applyPatchFn.functionArn,
    };
    const definitionBody = fs.existsSync(ASSETS.pipelineAsl)
      ? sfn.DefinitionBody.fromFile(ASSETS.pipelineAsl)
      : sfn.DefinitionBody.fromString(JSON.stringify({ Comment: "placeholder until services/agents/pipeline_asl.json exists", StartAt: "Noop", States: { Noop: { Type: "Pass", End: true } } }));

    this.pipeline = new sfn.StateMachine(this, "DueDiligence", {
      stateMachineName: `mye-${r.cfg.envName}-due-diligence`,
      stateMachineType: sfn.StateMachineType.STANDARD,
      definitionBody,
      definitionSubstitutions: substitutions,
      timeout: Duration.minutes(30),
      tracingEnabled: true,
      logs: { destination: new logs.LogGroup(this, "PipelineLogs", { retention: logs.RetentionDays.TWO_WEEKS }), level: sfn.LogLevel.ERROR },
    });
    this.personaFn.grantInvoke(this.pipeline);
    props.applyPatchFn.grantInvoke(this.pipeline);
  }
}
