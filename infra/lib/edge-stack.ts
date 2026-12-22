import { Annotations, CfnOutput, Duration, Fn, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import type * as lambda from "aws-cdk-lib/aws-lambda";
import type * as apigw from "aws-cdk-lib/aws-apigatewayv2";
import type { Construct } from "constructs";
import type { MyeConfig } from "./config.js";

export interface EdgeStackProps extends StackProps {
  cfg: MyeConfig;
  httpApi: apigw.IHttpApi;
  chatUrl: lambda.IFunctionUrl;
}

/**
 * One CloudFront distribution: `/` → static SPA (S3 + OAC), `/v1/chat/*` → chat Function URL (OAC, SigV4),
 * `/v1/*` → HTTP API. The web bucket lives here (not in CoreStack) so the OAC bucket policy doesn't
 * create a Core ↔ Edge dependency cycle.
 */
export class EdgeStack extends Stack {
  readonly distribution: cloudfront.Distribution;
  readonly webBucket: s3.Bucket;

  constructor(scope: Construct, id: string, props: EdgeStackProps) {
    super(scope, id, props);
    const { cfg } = props;

    this.webBucket = new s3.Bucket(this, "WebBucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: cfg.isProd ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
      autoDeleteObjects: !cfg.isProd,
    });

    const apiDomain = Fn.select(2, Fn.split("/", props.httpApi.apiEndpoint));
    const apiOrigin = new origins.HttpOrigin(apiDomain, { protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY });

    // FunctionUrlOrigin.withOriginAccessControl exists in recent aws-cdk-lib; fall back (with a warning) if not.
    const furl = origins.FunctionUrlOrigin as unknown as {
      withOriginAccessControl?: (u: lambda.IFunctionUrl, o?: object) => cloudfront.IOrigin;
    };
    let chatOrigin: cloudfront.IOrigin;
    if (typeof furl.withOriginAccessControl === "function") {
      chatOrigin = furl.withOriginAccessControl(props.chatUrl, { readTimeout: Duration.seconds(60) });
    } else {
      Annotations.of(this).addWarningV2("mye:no-furl-oac", "aws-cdk-lib lacks FunctionUrlOrigin.withOriginAccessControl; upgrade, chat URL needs OAC.");
      chatOrigin = new origins.FunctionUrlOrigin(props.chatUrl, { readTimeout: Duration.seconds(60) });
    }

    const noCache = cloudfront.CachePolicy.CACHING_DISABLED;
    const fwd = cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER;

    this.distribution = new cloudfront.Distribution(this, "Cdn", {
      comment: `myencubetore ${cfg.envName}`,
      defaultRootObject: "index.html",
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(this.webBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        compress: true,
      },
      additionalBehaviors: {
        "/v1/chat/*": {
          origin: chatOrigin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: noCache,
          originRequestPolicy: fwd,
        },
        "/v1/*": {
          origin: apiOrigin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: noCache,
          originRequestPolicy: fwd,
        },
      },
      // SPA routing: unknown paths fall back to index.html.
      errorResponses: [
        { httpStatus: 403, responseHttpStatus: 200, responsePagePath: "/index.html", ttl: Duration.seconds(0) },
        { httpStatus: 404, responseHttpStatus: 200, responsePagePath: "/index.html", ttl: Duration.seconds(0) },
      ],
    });

    new CfnOutput(this, "Url", { value: `https://${this.distribution.distributionDomainName}` });
    new CfnOutput(this, "WebBucketName", { value: this.webBucket.bucketName });
  }
}
