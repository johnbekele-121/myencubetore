import { Duration, Stack, type StackProps } from "aws-cdk-lib";
import * as lambda from "aws-cdk-lib/aws-lambda";
import type { Construct } from "constructs";
import { ASSETS } from "./config.js";
import { codeFrom } from "./assets.js";
import { fn } from "./lambda-defaults.js";
import type { CoreRefs } from "./types.js";

export interface EngineStackProps extends StackProps {
  core: CoreRefs;
}

/** Pure Rust engines behind one Lambda: invoke {op, input} → {output}. Stateless, no data grants. */
export class EngineStack extends Stack {
  readonly engineFn: lambda.Function;

  constructor(scope: Construct, id: string, props: EngineStackProps) {
    super(scope, id, props);
    this.engineFn = fn(this, "Engine", {
      runtime: lambda.Runtime.PROVIDED_AL2023,
      handler: "bootstrap",
      code: codeFrom(this, ASSETS.engine.dir, "rust"),
      memorySize: 256,
      timeout: Duration.seconds(10),
      environment: { RUST_LOG: "info", MYE_ENV: props.core.cfg.envName },
    });
  }
}
