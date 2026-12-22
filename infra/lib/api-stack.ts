import { CfnOutput, Duration, Stack, type StackProps } from "aws-cdk-lib";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as iam from "aws-cdk-lib/aws-iam";
import * as apigw from "aws-cdk-lib/aws-apigatewayv2";
import { HttpJwtAuthorizer } from "aws-cdk-lib/aws-apigatewayv2-authorizers";
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import type { Construct } from "constructs";
import { ASSETS } from "./config.js";
import { codeFrom } from "./assets.js";
import { baseEnv, fn, grantBedrockClaude, grantPublishRuns } from "./lambda-defaults.js";
import type { ServiceRefs } from "./types.js";

export interface ApiStackProps extends StackProps {
  refs: ServiceRefs;
}

/** HTTP API with Cognito JWT auth. Routes: /v1/ideas|reports|launch|byok → api (TS), /v1/profile → profile (Python). */
export class ApiStack extends Stack {
  readonly httpApi: apigw.HttpApi;
  readonly apiFn: lambda.Function;
  readonly profileFn: lambda.Function;

  constructor(scope: Construct, id: string, props: ApiStackProps) {
    super(scope, id, props);
    const r = props.refs;

    this.apiFn = fn(this, "Api", {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: ASSETS.api.handler,
      code: codeFrom(this, ASSETS.api.dir, "node"),
      environment: { ...baseEnv(r), ENGINE_FN: r.engineFn.functionName, BYOK_KEY_ID: r.byokKey.keyId },
    });
    // The api is the only report writer (ADR-0008): read/write app table, invoke engines for validation.
    r.appTable.grantReadWriteData(this.apiFn);
    r.engineFn.grantInvoke(this.apiFn);
    grantPublishRuns(r, this.apiFn);
    // BYOK: the api may only *encrypt* user keys, bound to the caller's userId encryption context.
    this.apiFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["kms:Encrypt", "kms:GenerateDataKey"],
        resources: [r.byokKey.keyArn],
        conditions: { Null: { "kms:EncryptionContext:userId": "false" } },
      }),
    );

    this.profileFn = fn(this, "Profile", {
      runtime: lambda.Runtime.PYTHON_3_13,
      handler: ASSETS.profile.handler,
      code: codeFrom(this, ASSETS.profile.dir, "python"),
      timeout: Duration.seconds(60),
      environment: { ...baseEnv(r), GRAPH_TABLE: r.graphTable.tableName, ENGINE_FN: r.engineFn.functionName },
    });
    r.graphTable.grantReadWriteData(this.profileFn);
    r.engineFn.grantInvoke(this.profileFn);
    grantBedrockClaude(this, this.profileFn); // extraction pass on import

    const authorizer = new HttpJwtAuthorizer("Cognito", `https://cognito-idp.${this.region}.amazonaws.com/${r.userPool.userPoolId}`, {
      jwtAudience: [r.userPoolClient.userPoolClientId],
    });
    this.httpApi = new apigw.HttpApi(this, "HttpApi", {
      apiName: `mye-${r.cfg.envName}-api`,
      defaultAuthorizer: authorizer,
      createDefaultStage: true,
    });
    const api = new HttpLambdaIntegration("ApiInt", this.apiFn);
    const profile = new HttpLambdaIntegration("ProfileInt", this.profileFn);
    for (const p of ["/v1/ideas", "/v1/reports", "/v1/launch", "/v1/byok"]) {
      this.httpApi.addRoutes({ path: `${p}/{proxy+}`, methods: [apigw.HttpMethod.ANY], integration: api });
      this.httpApi.addRoutes({ path: p, methods: [apigw.HttpMethod.ANY], integration: api });
    }
    this.httpApi.addRoutes({ path: "/v1/profile/{proxy+}", methods: [apigw.HttpMethod.ANY], integration: profile });
    this.httpApi.addRoutes({ path: "/v1/health", methods: [apigw.HttpMethod.GET], integration: api, authorizer: new apigw.HttpNoneAuthorizer() });

    new CfnOutput(this, "HttpApiUrl", { value: this.httpApi.apiEndpoint });
  }
}
