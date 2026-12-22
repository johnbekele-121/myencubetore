import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { Annotations } from "aws-cdk-lib";
import type { Construct } from "constructs";

/**
 * Use the built asset if it exists, otherwise an inline placeholder so `cdk synth` and tests
 * work in CI before Lambda builds run. Deploys warn loudly when a placeholder is used.
 */
export function codeFrom(scope: Construct, dir: string, runtime: "node" | "python" | "rust"): lambda.Code {
  if (fs.existsSync(dir)) return lambda.Code.fromAsset(dir);
  Annotations.of(scope).addWarningV2("mye:placeholder-code", `Asset ${dir} not built; using placeholder. Run tools/build-lambdas.sh before deploy.`);
  if (runtime === "python") return lambda.Code.fromInline("def handler(e, c):\n    return {'statusCode': 503, 'body': 'not built'}\n");
  if (runtime === "node") return lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 503, body: 'not built' });");
  // provided.al2023 has no inline code support, so stage a placeholder bootstrap in a temp dir.
  const tmp = path.join(os.tmpdir(), "mye-placeholder-rust");
  fs.mkdirSync(tmp, { recursive: true });
  fs.writeFileSync(path.join(tmp, "bootstrap"), "#!/bin/sh\necho not built\n", { mode: 0o755 });
  return lambda.Code.fromAsset(tmp);
}
