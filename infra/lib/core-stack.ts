import { CfnResource, Duration, RemovalPolicy, Stack, Token, type StackProps } from "aws-cdk-lib";
import * as kms from "aws-cdk-lib/aws-kms";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as cognito from "aws-cdk-lib/aws-cognito";
import type { Construct } from "constructs";
import { APP_PREFIX, type MyeConfig } from "./config.js";
import type { CoreRefs } from "./types.js";

export interface CoreStackProps extends StackProps {
  cfg: MyeConfig;
}

/** Stateful, shared resources: keys, tables, buckets, auth and the run-event API. */
export class CoreStack extends Stack {
  readonly refs: CoreRefs;

  constructor(scope: Construct, id: string, props: CoreStackProps) {
    super(scope, id, props);
    const { cfg } = props;
    const retain = cfg.isProd ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;

    const key = (name: string, description: string) =>
      new kms.Key(this, `${name}Key`, {
        alias: `alias/${APP_PREFIX}-${cfg.envName}-${name}`,
        description,
        enableKeyRotation: true,
        removalPolicy: retain,
      });
    const appKey = key("app", "App table and source cache");
    const graphKey = key("graph", "Builder graph (sensitive tier data)");
    const byokKey = key("byok", "Envelope key for user-supplied model API keys");

    // Single-table design, see docs/architecture.md "Data model".
    const appTable = new dynamodb.TableV2(this, "AppTable", {
      tableName: `${APP_PREFIX}-${cfg.envName}-app`,
      partitionKey: { name: "PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "SK", type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      encryption: dynamodb.TableEncryptionV2.customerManagedKey(appKey),
      timeToLiveAttribute: "ttl",
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: cfg.isProd },
      deletionProtection: cfg.isProd,
      removalPolicy: retain,
    });

    const graphTable = new dynamodb.TableV2(this, "GraphTable", {
      tableName: `${APP_PREFIX}-${cfg.envName}-graph`,
      partitionKey: { name: "PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "SK", type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      encryption: dynamodb.TableEncryptionV2.customerManagedKey(graphKey),
      globalSecondaryIndexes: [
        {
          indexName: "GSI1",
          partitionKey: { name: "GSI1PK", type: dynamodb.AttributeType.STRING },
          sortKey: { name: "GSI1SK", type: dynamodb.AttributeType.STRING },
        },
      ],
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: cfg.isProd },
      deletionProtection: cfg.isProd,
      removalPolicy: retain,
    });

    const sourcesBucket = new s3.Bucket(this, "SourcesBucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.KMS,
      encryptionKey: appKey,
      bucketKeyEnabled: true,
      enforceSSL: true,
      lifecycleRules: [{ prefix: "tmp/", expiration: Duration.days(7) }],
      removalPolicy: retain,
      autoDeleteObjects: !cfg.isProd,
    });

    const userPool = new cognito.UserPool(this, "Users", {
      userPoolName: `${APP_PREFIX}-${cfg.envName}-users`,
      selfSignUpEnabled: true,
      signInAliases: { email: true },
      autoVerify: { email: true },
      passwordPolicy: { minLength: 12, requireSymbols: false },
      mfa: cognito.Mfa.OPTIONAL,
      mfaSecondFactor: { sms: false, otp: true },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      removalPolicy: retain,
    });
    const userPoolClient = userPool.addClient("Web", {
      authFlows: { userSrp: true },
      generateSecret: false,
      preventUserExistenceErrors: true,
      accessTokenValidity: Duration.hours(1),
      refreshTokenValidity: Duration.days(30),
    });

    // AppSync Events (serverless pub/sub WebSocket). Raw CloudFormation resources so this compiles
    // on any aws-cdk-lib version; verify L1 props against current CDK / CFN docs before relying on them.
    const eventsApi = new CfnResource(this, "EventsApi", {
      type: "AWS::AppSync::Api",
      properties: {
        Name: `${APP_PREFIX}-${cfg.envName}-events`,
        EventConfig: {
          AuthProviders: [
            { AuthType: "AWS_IAM" },
            { AuthType: "AMAZON_COGNITO_USER_POOLS", CognitoConfig: { UserPoolId: userPool.userPoolId, AwsRegion: this.region } },
          ],
          ConnectionAuthModes: [{ AuthType: "AMAZON_COGNITO_USER_POOLS" }, { AuthType: "AWS_IAM" }],
          DefaultPublishAuthModes: [{ AuthType: "AWS_IAM" }],
          DefaultSubscribeAuthModes: [{ AuthType: "AMAZON_COGNITO_USER_POOLS" }],
        },
      },
    });
    const runsNamespace = "runs";
    const ns = new CfnResource(this, "RunsNamespace", {
      type: "AWS::AppSync::ChannelNamespace",
      properties: { ApiId: eventsApi.getAtt("ApiId"), Name: runsNamespace },
    });
    ns.addDependency(eventsApi);

    this.refs = {
      cfg,
      appKey,
      graphKey,
      byokKey,
      appTable,
      graphTable,
      sourcesBucket,
      userPool,
      userPoolClient,
      events: {
        apiArn: Token.asString(eventsApi.getAtt("ApiArn")),
        httpDns: Token.asString(eventsApi.getAtt("Dns.Http")),
        realtimeDns: Token.asString(eventsApi.getAtt("Dns.Realtime")),
        runsNamespace,
      },
    };
  }
}
