import { Duration } from "aws-cdk-lib";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as iam from "aws-cdk-lib/aws-iam";
import type { Construct } from "constructs";
import type { CoreRefs } from "./types.js";

/** Shared Lambda settings: arm64, JSON logs, bounded retention, X-Ray. */
export function fn(scope: Construct, id: string, props: lambda.FunctionProps): lambda.Function {
  return new lambda.Function(scope, id, {
    architecture: lambda.Architecture.ARM_64,
    memorySize: 512,
    timeout: Duration.seconds(30),
    tracing: lambda.Tracing.ACTIVE,
    loggingFormat: lambda.LoggingFormat.JSON,
    logGroup: new logs.LogGroup(scope, `${id}Logs`, { retention: logs.RetentionDays.TWO_WEEKS }),
    ...props,
    environment: { NODE_OPTIONS: "--enable-source-maps", POWERTOOLS_SERVICE_NAME: id, ...props.environment },
  });
}

/** Common env every service reads (see .env.example). */
export function baseEnv(core: CoreRefs): Record<string, string> {
  return {
    MYE_ENV: core.cfg.envName,
    MYE_REGION: core.cfg.region,
    APP_TABLE: core.appTable.tableName,
    MYE_EVENT_BUS: "appsync",
    EVENTS_HTTP_DNS: core.events.httpDns,
    EVENTS_NAMESPACE: core.events.runsNamespace,
  };
}

/** IAM permission to publish run events to the `runs` channel namespace only. */
export function grantPublishRuns(core: CoreRefs, grantee: iam.IGrantable): void {
  grantee.grantPrincipal.addToPrincipalPolicy(
    new iam.PolicyStatement({
      actions: ["appsync:EventPublish"],
      resources: [`${core.events.apiArn}/channelNamespace/${core.events.runsNamespace}`],
    }),
  );
}

/** Claude on Bedrock: foundation models and (EU) cross-region inference profiles, Anthropic only. */
export function grantBedrockClaude(scope: Construct & { region: string; account: string }, grantee: iam.IGrantable): void {
  grantee.grantPrincipal.addToPrincipalPolicy(
    new iam.PolicyStatement({
      actions: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
      resources: [
        "arn:aws:bedrock:*::foundation-model/anthropic.*",
        `arn:aws:bedrock:${scope.region}:${scope.account}:inference-profile/*anthropic.*`,
      ],
    }),
  );
}
