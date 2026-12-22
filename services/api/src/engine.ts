import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import type { Report, ReportPatch } from "@mye/contracts";

/** Engine ops used by the API. IO shapes are the contract with engines/score-engine. */
export interface ApplyPatchResult {
  report: Report;
  overallBefore: number;
  overallAfter: number;
  changed: string[]; // dimension keys whose score changed
}
export interface OverallResult {
  overall: number;
  passesGate: boolean;
}

export interface EngineClient {
  applyPatch(report: Report, patch: ReportPatch): Promise<ApplyPatchResult>;
  overall(report: Report): Promise<OverallResult>;
}

export class EngineError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Invokes engine-lambda with {op, input} → {output} | {error:{code,message}}. */
export class LambdaEngineClient implements EngineClient {
  constructor(
    private readonly functionName: string,
    private readonly lambda = new LambdaClient({}),
  ) {}

  applyPatch(report: Report, patch: ReportPatch) {
    return this.call<ApplyPatchResult>("score.applyPatch", { report, patch });
  }
  overall(report: Report) {
    return this.call<OverallResult>("score.overall", { report });
  }

  private async call<T>(op: string, input: unknown): Promise<T> {
    const res = await this.lambda.send(
      new InvokeCommand({ FunctionName: this.functionName, Payload: new TextEncoder().encode(JSON.stringify({ op, input })) }),
    );
    if (res.FunctionError) throw new EngineError("engine_crash", `${op}: ${res.FunctionError}`);
    const body = JSON.parse(new TextDecoder().decode(res.Payload)) as { output?: T; error?: { code: string; message: string } };
    if (body.error) throw new EngineError(body.error.code, body.error.message);
    if (body.output === undefined) throw new EngineError("engine_empty", `${op}: no output`);
    return body.output;
  }
}

/** Local dev: engine-lambda served over HTTP (e.g. `cargo lambda watch`), same {op,input} envelope. */
export class HttpEngineClient implements EngineClient {
  constructor(private readonly url: string) {}
  applyPatch(report: Report, patch: ReportPatch) {
    return this.call<ApplyPatchResult>("score.applyPatch", { report, patch });
  }
  overall(report: Report) {
    return this.call<OverallResult>("score.overall", { report });
  }
  private async call<T>(op: string, input: unknown): Promise<T> {
    const r = await fetch(this.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ op, input }) });
    const body = (await r.json()) as { output?: T; error?: { code: string; message: string } };
    if (body.error) throw new EngineError(body.error.code, body.error.message);
    if (!r.ok || body.output === undefined) throw new EngineError("engine_http", `${op}: HTTP ${r.status}`);
    return body.output;
  }
}
