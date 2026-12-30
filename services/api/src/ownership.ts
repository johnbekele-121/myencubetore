import type { Report, ReportPatch } from "@mye/contracts";

const MAX_VIOLATIONS = 10;
const FIT_INTAKE_ONLY = "setFitRequirements: only intake may set the fit requirements";

/** System (pipeline) patches are trusted for everything except what belongs to one persona. */
export function systemViolations(patch: ReportPatch): string[] {
  return patch.ops.some((op) => op.op === "setFitRequirements") ? [FIT_INTAKE_ONLY] : [];
}

/**
 * Who may write what, for persona-authored patches. Pure; empty result = allowed.
 * - dimension ops (setScore/adjustScore, addFinding with a dimension) need dimension.owner === author.id
 * - exception: an answer finding of a persona that owns no dimension may land on any dimension of the report
 * - addFinding: finding.persona must be the author
 * - removeFinding: only the author's own findings
 * - setThesis / setAssumption with text: intake only
 * - setScenario: never a persona
 * - setFitRequirements: intake only (no other author of any kind, see founderViolations and systemViolations)
 * - addSource: any persona (grounding.ts checks the fetch evidence); any op not listed here is refused
 */
export function ownershipViolations(report: Report, patch: ReportPatch): string[] {
  const author = patch.author.id;
  const owners = new Map(report.dimensions.map((d) => [d.key, d.owner as string]));
  const ownsNone = !report.dimensions.some((d) => d.owner === author);
  const out: string[] = [];
  const dimension = (op: string, key: string, anyOwner = false) => {
    const owner = owners.get(key);
    if (owner === undefined) out.push(`${op}: unknown dimension ${key}`);
    else if (owner !== author && !anyOwner) out.push(`${op}: dimension ${key} is owned by ${owner}, not ${author}`);
  };
  for (const op of patch.ops) {
    switch (op.op) {
      case "setScore":
      case "adjustScore":
        dimension(op.op, op.dimension);
        break;
      case "addFinding":
        if (op.finding.persona !== author) out.push(`addFinding ${op.finding.id}: finding persona ${op.finding.persona} is not ${author}`);
        // A finding stamped with `answer` is written by the API's own answer flow (the route refuses it from callers): it
        // lands on the question's dimension. Only a persona that owns no dimension may ask about another persona's.
        if (op.finding.dimension !== undefined) dimension(`addFinding ${op.finding.id}`, op.finding.dimension, op.finding.answer !== undefined && ownsNone);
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
      case "setFitRequirements":
        if (author !== "intake") out.push(FIT_INTAKE_ONLY);
        break;
      case "addSource":
        break;
      default:
        out.push(`${(op as { op: string }).op}: not permitted for personas`);
    }
  }
  return out.slice(0, MAX_VIOLATIONS);
}

/**
 * Founders: explicit allow-list, deny by default. Allowed ops:
 * setThesis, setAssumption, setScenario, setScore (manual only), addFinding (persona "founder", no dimension or a founder-owned one),
 * removeFinding (founder-authored findings only). Everything else (adjustScore, addSource, ...) is denied.
 */
export function founderViolations(report: Report, patch: ReportPatch): string[] {
  const out: string[] = [];
  const owners = new Map(report.dimensions.map((d) => [d.key, d.owner as string]));
  for (const op of patch.ops) {
    switch (op.op) {
      case "setThesis":
      case "setAssumption":
      case "setScenario":
        break;
      case "setScore":
        if (!op.manual) out.push(`setScore ${op.dimension}: founders may only set manual scores`);
        break;
      case "addFinding":
        if (op.finding.persona !== "founder") out.push(`addFinding ${op.finding.id}: founders may only add findings as persona founder`);
        if (op.finding.dimension !== undefined && owners.get(op.finding.dimension) !== "founder") {
          out.push(`addFinding ${op.finding.id}: dimension ${op.finding.dimension} is not founder-owned`);
        }
        break;
      case "removeFinding": {
        const f = report.findings.find((x) => x.id === op.findingId);
        if (f && f.persona !== "founder") out.push(`removeFinding ${op.findingId}: written by ${f.persona}, founders may only remove their own`);
        break;
      }
      default:
        out.push(`${(op as { op: string }).op}: not permitted for founders`);
    }
  }
  return out.slice(0, MAX_VIOLATIONS);
}
