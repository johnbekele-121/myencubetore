import type { Report, ReportPatch } from "@mye/contracts";

const MAX_VIOLATIONS = 10;

/**
 * Who may write what, for persona-authored patches. Pure; empty result = allowed.
 * - dimension ops (setScore/adjustScore, addFinding with a dimension) need dimension.owner === author.id
 * - addFinding: finding.persona must be the author
 * - removeFinding: only the author's own findings
 * - setThesis / setAssumption with text: intake only
 * - setScenario: never a persona
 */
export function ownershipViolations(report: Report, patch: ReportPatch): string[] {
  const author = patch.author.id;
  const owners = new Map(report.dimensions.map((d) => [d.key, d.owner as string]));
  const out: string[] = [];
  const dimension = (op: string, key: string) => {
    const owner = owners.get(key);
    if (owner === undefined) out.push(`${op}: unknown dimension ${key}`);
    else if (owner !== author) out.push(`${op}: dimension ${key} is owned by ${owner}, not ${author}`);
  };
  for (const op of patch.ops) {
    switch (op.op) {
      case "setScore":
      case "adjustScore":
        dimension(op.op, op.dimension);
        break;
      case "addFinding":
        if (op.finding.persona !== author) out.push(`addFinding ${op.finding.id}: finding persona ${op.finding.persona} is not ${author}`);
        if (op.finding.dimension !== undefined) dimension(`addFinding ${op.finding.id}`, op.finding.dimension);
        break;
      case "removeFinding": {
        const f = report.findings.find((x) => x.id === op.findingId);
        if (f && f.persona !== author) out.push(`removeFinding ${op.findingId}: written by ${f.persona}, not ${author}`);
        break;
      }
      case "setThesis":
        if (author !== "intake") out.push("setThesis: only intake may set the thesis");
        break;
      case "setAssumption":
        if (op.text !== undefined && author !== "intake") out.push(`setAssumption ${op.assumptionId}: only intake may set assumption text`);
        break;
      case "setScenario":
        out.push("setScenario: personas may not change the scenario");
        break;
      default:
        break;
    }
  }
  return out.slice(0, MAX_VIOLATIONS);
}

/** Founders edit prose and statuses, never agent-owned scores. A manual setScore is the founder's explicit override. */
export function founderViolations(patch: ReportPatch): string[] {
  const out: string[] = [];
  for (const op of patch.ops) {
    if (op.op === "adjustScore") out.push(`adjustScore ${op.dimension}: scores come only from personas`);
    if (op.op === "setScore" && !op.manual) out.push(`setScore ${op.dimension}: founders may only set manual scores`);
  }
  return out.slice(0, MAX_VIOLATIONS);
}
