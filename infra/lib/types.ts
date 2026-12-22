import type * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import type * as kms from "aws-cdk-lib/aws-kms";
import type * as s3 from "aws-cdk-lib/aws-s3";
import type * as cognito from "aws-cdk-lib/aws-cognito";
import type * as lambda from "aws-cdk-lib/aws-lambda";
import type * as sfn from "aws-cdk-lib/aws-stepfunctions";
import type { MyeConfig } from "./config.js";

export interface CoreRefs {
  cfg: MyeConfig;
  appKey: kms.IKey;
  graphKey: kms.IKey;
  byokKey: kms.IKey;
  appTable: dynamodb.ITable;
  graphTable: dynamodb.ITable;
  sourcesBucket: s3.IBucket;
  userPool: cognito.IUserPool;
  userPoolClient: cognito.IUserPoolClient;
  /** AppSync Events API: ARN, HTTP endpoint (publish) and realtime endpoint (subscribe). */
  events: { apiArn: string; httpDns: string; realtimeDns: string; runsNamespace: string };
}

export interface ServiceRefs extends CoreRefs {
  engineFn: lambda.IFunction;
}

export interface LambdaSet {
  functions: lambda.IFunction[];
}

export type { sfn };
