import { Duration, Stack, type StackProps } from "aws-cdk-lib";
import * as lambda from "aws-cdk-lib/aws-lambda";
import type * as sfn from "aws-cdk-lib/aws-stepfunctions";
import type { Construct } from "constructs";
import { ASSETS } from "./config.js";
import { codeFrom } from "./assets.js";
import { baseEnv, fn, grantBedrockClaude, grantPublishRuns } from "./lambda-defaults.js";
import type { ServiceRefs } from "./types.js";

export interface ChatStackProps extends StackProps {
  refs: ServiceRefs;
  pipeline: sfn.IStateMachine;
  personaFn: lambda.IFunction;
}

/** Chat turns stream over a Lambda Function URL (RESPONSE_STREAM), reachable only via CloudFront OAC. */
export class ChatStack extends Stack {
  readonly chatFn: lambda.Function;
  readonly chatUrl: lambda.FunctionUrl;

  constructor(scope: Construct, id: string, props: ChatStackProps) {
    super(scope, id, props);
    const r = props.refs;
    this.chatFn = fn(this, "Chat", {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: ASSETS.chat.handler,
      code: codeFrom(this, ASSETS.chat.dir, "node"),
      memorySize: 1024,
      timeout: Duration.minutes(5),
      environment: {
        ...baseEnv(r),
        ENGINE_FN: r.engineFn.functionName,
        PIPELINE_ARN: props.pipeline.stateMachineArn,
        PERSONA_FN: props.personaFn.functionName,
        USER_POOL_ID: r.userPool.userPoolId,
        USER_POOL_CLIENT_ID: r.userPoolClient.userPoolClientId,
      },
    });
    r.appTable.grantReadWriteData(this.chatFn); // sessions and turns
    r.engineFn.grantInvoke(this.chatFn); // navigator search, quick score previews
    props.pipeline.grantStartExecution(this.chatFn);
    props.personaFn.grantInvoke(this.chatFn); // agent / multi modes
    grantPublishRuns(r, this.chatFn);
    grantBedrockClaude(this, this.chatFn); // quick "chat" mode answers

    // IAM auth: only CloudFront (signing via OAC) can call the URL. The handler verifies the Cognito JWT itself.
    this.chatUrl = this.chatFn.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.AWS_IAM,
      invokeMode: lambda.InvokeMode.RESPONSE_STREAM,
    });
  }
}
