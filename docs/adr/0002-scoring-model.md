# 0002. Scoring model: rubric, confidence, weights, dealbreakers

- Status: accepted
- Date: 2026-12-26
- Delivers: Phase 7, WP2 (`docs/delivery/phase-7.md`). Builds on ADR-0001 (two processes, engines in-process).

## Context

Phase 7's assessment of seven real runs found scores that cannot support a decision: 79% of dimension scores in 4–6, none above 7, a meaningless idea scoring above real ones, evidence quality and idea quality folded into one number, a flat average against a 6.5 gate, and founder answers that never move a score. Facts in the code today (all read, `path:line`):

| Fact                                                                                                                                                       | Where                                                                                                                        |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `overall` is `Σ score·weight / Σ weight` over assessed dimensions; `dimensions.yaml` gives all nine dimensions weight 1.0                                  | `engines/score-engine/src/lib.rs:45-57`, `services/agents/dimensions.yaml:8-16`                                              |
| Verdict is `go` at or above the gate, `conditional` from 5.5, else `no-go`; `incomplete` when assessed < ceil(3/4 total)                                   | `lib.rs:13,60-91`                                                                                                            |
| `setScore` carries only `dimension, score, manual`; `adjustScore` needs a free-text `evidence` string, delta within ±2                                     | `packages/contracts/schemas/patch.schema.json:37-38`, `lib.rs:15,255-282`, `engines/contracts-types/src/lib.rs:209-219`      |
| `score.overall` takes `{dimensions, gate}` only, so it cannot see findings or sources                                                                      | `engines/engine-core/src/lib.rs:33-42,71-74`                                                                                 |
| Dimensions have no rationale or evidence; `Finding` has no link to a Q&A answer                                                                            | `report.schema.json:94-134,135-175`                                                                                          |
| Rust and Python contract types are hand-written, only TS is generated (CLAUDE.md says all three are generated)                                             | `engines/contracts-types/src/lib.rs:3`, `packages/py-kit/src/mye_kit/contracts.py:3`, `packages/contracts/scripts/gen.mjs:2` |
| Personas are told to end with `setScore` taking "only dimension and score" and to explain it in a finding; the example uses `adjustScore`                  | `services/agents/personas/_shared.md:19,24`                                                                                  |
| Finding ids are assigned by the tool, so a model cannot reference them in the same call                                                                    | `services/agents/src/mye_agents/tools/builtin.py:224-242`, `_shared.md:23`                                                   |
| `engine_score` offers `overall` and `applyPatch` only; `market.md:21` says "let `engine_score` combine the numbers", which no op does                      | `builtin.py:107-119`, `personas/market.md:21`                                                                                |
| The IC persona restates the thresholds itself (Go at the gate, Conditional within 1.0, No-go)                                                              | `personas/ic.md:20,24`                                                                                                       |
| Q&A: the evaluator proposes only `addFinding` and `setAssumption`; a score is never proposed; `Question.dimension` is free text up to 600 chars, not a key | `services/api/src/qa-rules.ts:33-38`, `services/agents/src/mye_agents/answers.py:9`, `qa.schema.json:23,70`                  |
| Answer route applies the evaluator patch as `author persona:<by>` and has no re-score step                                                                 | `services/api/src/app.ts:299-356`                                                                                            |
| `summary.overall` is the only derived number stored per version; `VersionSummary` is a TS-only type, not a contract; `summary_json` is a free JSON column  | `services/api/src/types.ts:27-33`, `apps/web/src/api/client.ts:78-86`, `services/api/src/db/migrations.ts:19`                |
| UI and PDF can show only "Passes the gate", "Below the gate", "Incomplete"; `toOverallOutput` maps anything unknown to `conditional`                       | `apps/web/src/lib/verdict.ts:8-15`, `services/api/src/pdf/report-pdf.ts:306-311`, `services/api/src/engine.ts:62-67`         |
| The prototype gate opens only on `go`                                                                                                                      | `services/api/src/engine.ts:15`, `services/api/src/stages.ts:147-156`                                                        |
| Persona catalog (`GET /v1/personas`) carries metadata only, cached in Node; the PDF is built in Node with no Python call                                   | `services/agents/src/mye_agents/server.py:139,613-619`, `services/api/src/personas-proxy.ts:38-69`, `app.ts:206-231`         |

## Decision

Score is about the idea; confidence is about the evidence; both are computed or constrained by code, not by prompts.

1. **Rubric as contract data.** Nine files `packages/contracts/rubrics/<dimension>.json`, validated by a new `rubric.schema.json`, five anchored bands each. Python reads the directory (like schemas, override `MYE_RUBRICS_DIR`); `pnpm gen` also bundles them to `packages/contracts/gen/rubrics.json`, which Node (API, PDF) and the web import as `@mye/contracts/rubrics`. Not via the persona catalog: the PDF would then depend on the Python process.
2. **Persona scores.** Initial score = `setScore`; each carries `rationale`, `evidenceIds` (finding ids) and `wouldChange`. Persona scores are integers 1–10 so bands, "3 or lower" and the dealbreaker line are unambiguous. The engine rejects a persona score without rationale or evidence. The founder's manual score keeps 0–10 decimals, rationale optional.
3. **Confidence is an engine output** (`score.assess`), per dimension and overall, from the evidence findings' grounding and accepted founder answers. It is never stored on the dimension and never written by a model.
4. **Weights by lens** from a table in the engine, selected by `scenario.funding`. Under the new model `Dimension.weight` is ignored; the assessment returns the weights it used.
5. **Dealbreakers and verdict** (`go | conditional | no-go | needs-evidence | incomplete`) are engine outputs from one decision table.
6. **Versioning of the model.** New reports carry `scoringModel: 2` (set by the API on version 1). Reports without it are scored exactly as before (weights as stored, legacy verdict rules); confidence is shown but gates nothing.
7. **Derived values are stored in the version summary** (`summary.assessment`), written by the API from the engine's output at each version. The `Report` aggregate stays evidence and scores only.
8. **Answers re-score.** An accepted or partial answer starts a bounded re-score run for the owning persona, restricted to one `adjustScore` on that dimension (integer delta, within ±2), applied by the API as a new version.

## Contract changes

All edits in `packages/contracts/schemas`, then `pnpm gen`; Rust (`engines/contracts-types/src/lib.rs`) and Python (`packages/py-kit/src/mye_kit/contracts.py`) mirrors are updated by hand in the same PR, guarded by their round-trip and schema-drift tests and by `pnpm check` (`package.json:15`).

### patch.schema.json: `setScore` and `adjustScore`

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["op", "dimension", "score"],
  "properties": {
    "op": { "const": "setScore" },
    "dimension": { "type": "string" },
    "score": { "type": "number", "minimum": 0, "maximum": 10 },
    "manual": { "type": "boolean", "default": false },
    "rationale": { "type": "string", "minLength": 3, "maxLength": 600 },
    "evidenceIds": { "type": "array", "maxItems": 12, "uniqueItems": true, "items": { "type": "string" } },
    "wouldChange": { "type": "string", "minLength": 3, "maxLength": 240 }
  }
}
```

`adjustScore`: required `op, dimension, delta`; `delta` stays −2..2; `evidence` (string) becomes optional and deprecated; same three new properties.

Naming deviation from the brief: the id list is `evidenceIds`, not `evidence`, because `adjustScore.evidence` is already a free-text string in stored patches (`patch.schema.json:38`) and renaming it would break stored patches.

Rules enforced by `score.applyPatch` (the schema cannot express them because they depend on author and report):

| Rule                                                                                                                                                                              | Applies to                                                  | Error code                                                    |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------- |
| `rationale` at least 20 characters after trim                                                                                                                                     | persona authors, model 2                                    | `invalid`                                                     |
| `evidenceIds` 1..12, each an existing finding whose `dimension` equals the scored one, checked after all ops of the patch ran (so a finding added later in the same patch counts) | persona authors, model 2; for the founder only when present | `unknown_target` (missing id), `ungrounded` (other dimension) |
| `setScore.score` integer 1..10; `adjustScore.delta` non-zero integer                                                                                                              | persona authors, model 2                                    | `out_of_bounds`                                               |
| `setScore` replaces `rationale`, `evidenceIds`, `wouldChange` on the dimension; `adjustScore` replaces `rationale` and `wouldChange` but adds its `evidenceIds` to the existing ones (op ids first, then existing, no duplicates; over 12 it keeps all op ids and fills with existing ones, cited grounding first). Absent values clear (a manual override must not keep a persona's rationale); an absent `adjustScore` list keeps the existing evidence. Model 2 only; model 1 replaces as before | all                                                         | none                                                          |
| Legacy reports (no `scoringModel`) keep today's rules: `adjustScore` needs a non-blank `evidence` string or `evidenceIds`                                                         | all                                                         | `ungrounded`                                                  |

Existing checks stand: personas cannot set manual scores (`grounding.ts:40-42`), ownership by `dimension.owner` (`ownership.ts:22-27`), founders may only `setScore` with `manual: true` and never `adjustScore` (`ownership.ts:58-86`).

### report.schema.json

```json
"Report.properties.scoringModel": { "type": "integer", "enum": [2],
  "description": "Absent = legacy flat model. The API sets 2 on version 1; it never changes." },

"Dimension.properties": {
  "rationale":   { "type": "string", "maxLength": 600 },
  "evidenceIds": { "type": "array", "maxItems": 12, "items": { "type": "string" } },
  "wouldChange": { "type": "string", "maxLength": 240 } },
"Dimension.weight.description": "Legacy relative weight. Ignored when scoringModel is 2: the engine's lens table applies.",

"Finding.properties.answer": { "type": "object", "additionalProperties": false,
  "required": ["questionId", "verdict"],
  "properties": { "questionId": { "type": "string", "pattern": "^[A-Za-z0-9_.:-]{1,64}$" },
                  "verdict": { "enum": ["accepted", "partial"] } },
  "description": "Set only by services/api when it applies a founder-answer patch (qa-rules.ts). Rejected on POST /reports/:id/patches." },

"VersionSummary": { "type": "object", "additionalProperties": false,
  "required": ["version", "author", "reason", "overall", "createdAt"],
  "properties": { "version": { "type": "integer", "minimum": 1 }, "author": { "type": "string" },
    "reason": { "type": "string" }, "overall": { "type": "number" },
    "verdict": { "$ref": "engine.schema.json#/$defs/Verdict" },
    "confidence": { "$ref": "engine.schema.json#/$defs/ConfidenceLevel" },
    "assessment": { "$ref": "engine.schema.json#/$defs/Assessment" },
    "createdAt": { "type": "string", "format": "date-time" } } }
```

`VersionSummary` becomes a contract (replaces the hand-written types at `services/api/src/types.ts:27` and `apps/web/src/api/client.ts:78`). `GET /v1/reports/:id/versions` (list) omits `assessment` and returns `verdict` and `confidence`; the single-version route returns all of it. A version without `assessment` (stored before this ADR) gets one computed on read.

Where each report-level value lives:

| Value                                                                                            | Lives in                                                                                     | Written by                                                                                  |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| overall, verdict, overall confidence, dealbreakers, per-dimension confidence, weights used, lens | `VersionSummary.assessment` (derived, JSON in existing `summary_json`)                       | `services/api`, from the engine output at each version append; computed on read when absent |
| per-dimension score, rationale, evidence ids, would-change                                       | `Report.dimensions[]`                                                                        | patch ops through `services/api`                                                            |
| lens                                                                                             | `Report.scenario.funding` (unchanged); `setScenario` changes it, the next assessment follows | founder patch                                                                               |
| gate                                                                                             | `Report.gate` (unchanged, default 6.5)                                                       | skeleton                                                                                    |

### engine.schema.json

`op` enum gains `"score.assess"`. `score.overall` stays (legacy op, now deprecated; remove in WP7). New and changed `$defs`:

```json
"Verdict": { "enum": ["go", "conditional", "no-go", "needs-evidence", "incomplete"] },
"ConfidenceLevel": { "enum": ["low", "medium", "high"] },
"Lens": { "enum": ["bootstrapped", "angel", "vc", "grant"] },
"AssessInput": { "type": "object", "additionalProperties": false, "required": ["report"],
  "properties": { "report": { "$ref": "report.schema.json" } } },
"EvidenceCounts": { "type": "object", "additionalProperties": false,
  "required": ["citedSources", "graphFindings", "estimates", "acceptedAnswers"],
  "properties": { "citedSources": { "type": "integer", "minimum": 0 }, "graphFindings": { "type": "integer", "minimum": 0 },
                  "estimates": { "type": "integer", "minimum": 0 }, "acceptedAnswers": { "type": "integer", "minimum": 0 } } },
"EvidenceDelta": { "type": "object", "additionalProperties": false,
  "properties": { "citedSources": { "type": "integer", "minimum": 0 }, "graphFindings": { "type": "integer", "minimum": 0 },
                  "acceptedAnswers": { "type": "integer", "minimum": 0 } },
  "description": "Extra evidence that, on its own, reaches the next level." },
"NextLevel": { "type": "object", "additionalProperties": false, "required": ["level", "alternatives"],
  "properties": { "level": { "enum": ["medium", "high"] },
                  "alternatives": { "type": "array", "minItems": 1, "items": { "$ref": "#/$defs/EvidenceDelta" } } } },
"DimensionAssessment": { "type": "object", "additionalProperties": false,
  "required": ["key", "assessed", "score", "weightPoints", "weightShare", "core", "confidence", "evidence"],
  "properties": { "key": { "type": "string" }, "assessed": { "type": "boolean" }, "score": { "type": "number" },
    "band": { "type": "integer", "minimum": 1, "maximum": 5, "description": "Rubric band index; absent when not assessed" },
    "weightPoints": { "type": "number" }, "weightShare": { "type": "number", "description": "points / sum of all points; 0..1" },
    "core": { "type": "boolean" }, "confidence": { "$ref": "#/$defs/ConfidenceLevel" },
    "evidence": { "$ref": "#/$defs/EvidenceCounts" }, "nextLevel": { "$ref": "#/$defs/NextLevel" } } },
"Dealbreaker": { "type": "object", "additionalProperties": false, "required": ["dimension", "score", "confidence"],
  "properties": { "dimension": { "type": "string" }, "score": { "type": "number" }, "confidence": { "$ref": "#/$defs/ConfidenceLevel" } } },
"Reason": { "type": "object", "additionalProperties": false, "required": ["code"],
  "properties": { "code": { "enum": ["incomplete", "dealbreaker", "low-confidence", "below-no-go-floor",
                                     "core-low-confidence", "core-unassessed", "unconfirmed-low-score", "below-gate"] },
                  "dimension": { "type": "string" } } },
"Assessment": { "type": "object", "additionalProperties": false,
  "required": ["model", "lens", "gate", "overall", "verdict", "confidence", "assessed", "total", "dimensions", "dealbreakers", "reasons", "missingEvidence"],
  "properties": { "model": { "enum": [1, 2] }, "lens": { "$ref": "#/$defs/Lens" }, "gate": { "type": "number" },
    "overall": { "type": "number" }, "verdict": { "$ref": "#/$defs/Verdict" }, "confidence": { "$ref": "#/$defs/ConfidenceLevel" },
    "assessed": { "type": "integer" }, "total": { "type": "integer" },
    "dimensions": { "type": "array", "items": { "$ref": "#/$defs/DimensionAssessment" } },
    "dealbreakers": { "type": "array", "items": { "$ref": "#/$defs/Dealbreaker" } },
    "reasons": { "type": "array", "items": { "$ref": "#/$defs/Reason" } },
    "missingEvidence": { "type": "array", "items": { "type": "string" },
      "description": "Keys of assessed dimensions at low confidence, by weight points descending then canonical order" } } }
```

`score.applyPatch` output becomes `{report, diff, assessment}`; `Diff` (`lib.rs:93-102`) gains `verdictBefore`, `confidenceBefore`, `confidenceAfter`. `score.overall` output keeps its shape; its `Verdict` type widens (it never emits `needs-evidence`).

### Q&A and rescore (qa.schema.json)

| Change                                                                        | Shape                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ProposedQuestion` and `Question`                                             | optional `dimensionKey`: `{"type":"string","pattern":"^[a-z_]+$"}`, set by `ask_founder` as an enum of the persona's `owns` (any of the nine keys if it owns none); the named dimension's owner re-scores. Fallback for old questions: the single dimension whose `owner` is `by`; none or several: no re-score (`skipped`)     |
| `Question`                                                                    | optional `rescore`: `{status: running \| done \| unchanged \| failed \| skipped, dimensionKey, runId?, attempts (0..3), fromVersion?, toVersion?, scoreBefore?, scoreAfter?, note? (maxLength 200)}`. Persisted in a new nullable `questions.rescore_json` column (next free migration; today's last is 7, `migrations.ts:111`) |
| `AnswerResponse` (new `$def`, documents today's inline reply at `app.ts:352`) | `{verdict, question, version?, patchError?, rescore?}`                                                                                                                                                                                                                                                                          |
| `RescoreRequest` (Node to Python)                                             | `{ideaId, runId, persona, dimensionKey, answers: [{questionId, question, answer (max 4000), verdict, findingIds}] (1..5)}`                                                                                                                                                                                                      |
| `RescoreAccepted` (Python reply, 202)                                         | `{runId}`                                                                                                                                                                                                                                                                                                                       |

### events.schema.json

`Mode` gains `"rescore"`. `report.version.created` gains optional `verdictBefore`, `verdictAfter`, `confidenceAfter` (consumers ignore unknown fields, line 5). No new event types: a re-score run emits the existing `run.started` (mode `rescore`), `agent.started`, `tool.call`, `tool.result`, `report.patch.proposed`, `report.version.created`, `agent.done`, `run.done` / `run.error`.

### New: rubric.schema.json

```json
{
  "$id": "https://myencubetore.dev/schemas/rubric.schema.json",
  "title": "Rubric",
  "type": "object",
  "additionalProperties": false,
  "required": ["key", "label", "measures", "bands", "evidenceHints"],
  "properties": {
    "key": { "type": "string", "pattern": "^[a-z_]+$" },
    "label": { "type": "string", "maxLength": 40 },
    "measures": {
      "type": "string",
      "maxLength": 200,
      "description": "What the dimension measures about the idea, never about the evidence"
    },
    "bands": { "type": "array", "minItems": 5, "maxItems": 5, "items": { "$ref": "#/$defs/Band" } },
    "evidenceHints": {
      "type": "array",
      "minItems": 1,
      "maxItems": 5,
      "items": { "type": "string", "maxLength": 160 }
    }
  },
  "$defs": {
    "Band": {
      "type": "object",
      "additionalProperties": false,
      "required": ["range", "name", "summary", "criteria"],
      "properties": {
        "range": {
          "type": "array",
          "minItems": 2,
          "maxItems": 2,
          "items": { "type": "integer", "minimum": 1, "maximum": 10 }
        },
        "name": { "type": "string", "maxLength": 24 },
        "summary": { "type": "string", "maxLength": 160 },
        "criteria": {
          "type": "array",
          "minItems": 2,
          "maxItems": 4,
          "items": { "type": "string", "maxLength": 200 }
        }
      }
    }
  }
}
```

A contract test asserts: bands are in order `[1,2] [3,4] [5,6] [7,8] [9,10]`; one file per key in `dimensions.yaml`; no identity-attribute words (nationality, age, health, religion, family, appearance) in any text.

### Backward compatibility of stored data

| Stored thing                                                        | Behaviour                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Report without `scoringModel`, `rationale`, `evidenceIds`, `answer` | Loads (all new fields optional). `score.assess` runs in model 1: stored `weight`s, legacy verdict (`incomplete` / `go` at gate / `conditional` from 5.5 / `no-go`), no dealbreakers, confidence computed but not used for the verdict. Overall and verdict equal today's. UI shows a note "Scored with the earlier model" |
| Stored patches with `adjustScore.evidence` only                     | Still deserialise (`evidence` optional, `evidenceIds` optional)                                                                                                                                                                                                                                                           |
| Version rows without `summary.assessment`                           | Computed on read by `score.assess`; not backfilled                                                                                                                                                                                                                                                                        |
| `score.overall` callers                                             | Unchanged until each is moved to `score.assess` (API, web preview, Python tool, in this WP); the op is removed in WP7                                                                                                                                                                                                     |
| Python `Report` (`extra="forbid"`, `contracts.py:26-29`)            | Must gain the new optional fields in the same PR, or reading a new report back from the API fails                                                                                                                                                                                                                         |

## Engine design

Crate `engines/score-engine`, split into `model.rs` (constants and tables), `confidence.rs`, `assess.rs`; `lib.rs` keeps patch application. `engine-core` adds `EngineOp::ScoreAssess` (`engines/engine-core/src/lib.rs:71`), input `AssessInput`, output `Assessment`. `engine-wasm` and `engine-py` dispatch through `engine-core`, so they need only a rebuild.

### Constants (`model.rs`, each with a unit test)

| Name                                | Value                                                                     | Reason                                                                                                                                                                                                                     |
| ----------------------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NO_GO_MARGIN`                      | 1.0 below the gate (5.5 at gate 6.5)                                      | Equals today's `CONDITIONAL_FLOOR` (`lib.rs:13`) expressed relative to the gate; "well below" without changing the calibration before real-model data exists                                                               |
| `DEALBREAKER_MAX_SCORE`             | 3.0 (inclusive)                                                           | Decision 5                                                                                                                                                                                                                 |
| `DEALBREAKER_MIN_CONFIDENCE`        | `medium`                                                                  | Decision 5                                                                                                                                                                                                                 |
| `CONF_LOW_BELOW` / `CONF_HIGH_FROM` | 0.6 / 1.4                                                                 | Overall confidence points (low 0, medium 1, high 2), weighted mean over assessed dimensions: below 0.6 means low-confidence dimensions carry most of the weight; 1.4 means high carries most. Compared with 1e-9 tolerance |
| `ConfidenceRules`                   | `high_sources 3`, `high_sources_with_answer 2`, `medium_graph_findings 2` | Decision 3; one struct so WP5 changes numbers or adds tier/date terms in one place                                                                                                                                         |

### Weight table (relative points; the engine normalises)

| Dimension key                | Persona    | bootstrapped | angel | vc  | grant |
| ---------------------------- | ---------- | ------------ | ----- | --- | ----- |
| `market` (market size)       | market     | 1            | 2     | 3   | 1     |
| `problem` (problem severity) | customer   | 3            | 3     | 3   | 3     |
| `customer` (customer pull)   | customer   | 3            | 3     | 3   | 2     |
| `competition`                | intel      | 1            | 2     | 3   | 1     |
| `regulatory`                 | compliance | 1            | 1     | 1   | 2     |
| `feasibility`                | tech       | 2            | 1.5   | 1   | 3     |
| `gtm` (go-to-market)         | bizdev     | 2            | 2     | 2   | 1     |
| `economics` (unit economics) | cfo        | 3            | 2.5   | 2   | 1     |
| `founder` (founder fit)      | founder    | 2            | 2     | 2   | 2     |
| **Sum**                      |            | 18           | 19    | 20  | 16    |

Angel is defined as the mean of bootstrapped and vc (no extra judgement; a test asserts it). A dimension key not in the table gets 1 point; a lens absent from the report (none can be, the enum is required) falls back to `bootstrapped`. All points fit the existing `weight` range 0..3.

### Core dimensions

| Lens         | Core                                             |
| ------------ | ------------------------------------------------ |
| angel, grant | `problem`, `customer`, `regulatory`              |
| bootstrapped | `problem`, `customer`, `regulatory`, `economics` |
| vc           | `problem`, `customer`, `regulatory`, `market`    |

### Confidence

Evidence set of dimension `d` = findings named by `Dimension.evidenceIds`, plus findings with `dimension == d` and `answer.verdict == accepted`. If `evidenceIds` is absent (legacy score, manual score) the set is every finding with `dimension == d`. Counts:

| Count             | Definition                                                                    |
| ----------------- | ----------------------------------------------------------------------------- |
| `citedSources`    | distinct source ids across evidence findings with `cited` grounding           |
| `graphFindings`   | evidence findings with `graph` grounding                                      |
| `estimates`       | evidence findings with `estimate` grounding                                   |
| `acceptedAnswers` | distinct `answer.questionId` with verdict `accepted` (partial counts nothing) |

Internally the rule function takes `EvidenceInput { cited: Vec<CitedSource { id, tier: Option<_>, published_at: Option<String> }>, graph_findings: u32, estimates: u32, accepted_answers: u32, graph_counts_as_cited: bool }`. WP5 fills `tier` and `published_at` from new optional `Source` fields and extends `ConfidenceRules`; nothing in `AssessInput` or `Assessment` changes. Let `s = citedSources`, plus `graphFindings` when `graph_counts_as_cited` (true only for `founder`), `g = graphFindings`, `a = acceptedAnswers`.

| Level  | Condition (first match)                           |
| ------ | ------------------------------------------------- |
| high   | `s >= 3`, or `s >= 2 and a >= 1`                  |
| medium | `s >= 1`, or `a >= 1`, or (`g >= 2`, not founder) |
| low    | otherwise (estimates never raise a level)         |

`nextLevel` lists alternatives that each reach the next level alone, with dominated alternatives dropped: low to medium `{citedSources:1}`, `{acceptedAnswers:1}`, and for non-founder `{graphFindings: 2-g}` (founder: `{graphFindings:1}`); medium to high `{citedSources: 3-s}` and `{citedSources: max(0,2-s), acceptedAnswers: max(0,1-a)}`. Absent at high.

Overall confidence: weighted mean `m = Σ points·level / Σ points` over assessed dimensions (low 0, medium 1, high 2); `m < 0.6` low, `m >= 1.4` high, else medium; nothing assessed is low.

### Dealbreakers

Model 2 only. Dimension is assessed, core for the lens, `score <= 3.0`, confidence at least medium. A core dimension at `score <= 3.0` with low confidence is not a dealbreaker; it yields reason `unconfirmed-low-score` and is first in `missingEvidence`.

### Verdict decision table (first matching row wins; model 2)

| #   | Condition                                                                     | Verdict          | Reasons emitted                                                                      |
| --- | ----------------------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------ |
| 1   | `assessed < ceil(3·total/4)`, or `total == 0`                                 | `incomplete`     | `incomplete`                                                                         |
| 2   | at least one dealbreaker                                                      | `no-go`          | `dealbreaker` per dimension                                                          |
| 3   | overall confidence is low                                                     | `needs-evidence` | `low-confidence`; `unconfirmed-low-score` where it applies; `missingEvidence` filled |
| 4   | `overall < gate - 1.0`                                                        | `no-go`          | `below-no-go-floor`                                                                  |
| 5   | `overall >= gate` and every core dimension is assessed and not low confidence | `go`             | none                                                                                 |
| 6   | otherwise                                                                     | `conditional`    | `below-gate`, and/or `core-low-confidence`, `core-unassessed` per dimension          |

`missingEvidence` is also filled for `conditional` rows caused by a core low confidence. Model 1 uses the legacy rules and sets `dealbreakers: []`. `overall` is unrounded; displays round to one decimal with the existing `fmt`.

### Golden tests (`engines/score-engine/tests/golden.rs`; numbers computed by hand and checked here)

Evidence shorthand: H = 3 distinct cited sources; M = 1 cited source; L = estimates only; F2 = founder with 2 graph findings (medium). Weights are the lens table.

| #   | Case                          | Lens          | Scores (market, problem, customer, competition, regulatory, feasibility, gtm, economics, founder)                                                                                                                                                                                                                                                                         | Evidence                                                                                                               | Overall            | Confidence                            | Verdict                                                                                                               |
| --- | ----------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------ | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| A   | Strong idea                   | bootstrapped  | 7, 9, 8, 6, 7, 8, 7, 8, 7 (139/18)                                                                                                                                                                                                                                                                                                                                        | H: market, problem, customer, feasibility, economics; M: competition, regulatory, gtm; F2: founder (m = 30/18 = 1.667) | 7.7222             | high                                  | `go`                                                                                                                  |
| B   | Weak idea                     | bootstrapped  | 4, 4, 4, 3, 5, 6, 4, 4, 5 (78/18)                                                                                                                                                                                                                                                                                                                                         | M everywhere (m = 1.0)                                                                                                 | 4.3333             | medium                                | `no-go` (row 4; no core at or below 3)                                                                                |
| C   | Well-evidenced weak idea      | bootstrapped  | 8, 9, **3**, 8, 8, 9, 8, 9, 8 (137/18)                                                                                                                                                                                                                                                                                                                                    | H everywhere (m = 2.0)                                                                                                 | 7.6111             | high                                  | `no-go`, dealbreaker `{customer, 3, high}` although overall is above the gate                                         |
| D   | Promising, thin evidence      | vc            | 8, 8, 7, 7, 7, 7, 7, 7, 7 (146/20)                                                                                                                                                                                                                                                                                                                                        | M: problem; L: all others (m = 3/20 = 0.15)                                                                            | 7.3                | low                                   | `needs-evidence`; `missingEvidence` = market, customer, competition, gtm, economics, founder, regulatory, feasibility |
| E   | Incomplete                    | bootstrapped  | market, competition, regulatory unassessed; 8, 8, 7, 7, 7, 7 for problem, customer, economics, feasibility, gtm, founder (111/15)                                                                                                                                                                                                                                         | M on assessed                                                                                                          | 7.4                | medium                                | `incomplete` (6 of 9 assessed, needs 7)                                                                               |
| F   | Old report, no new fields     | n/a (model 1) | `shiftplate()` fixture, `lib.rs:319-342`                                                                                                                                                                                                                                                                                                                                  | the one finding has no dimension                                                                                       | 6.2974 (61.4/9.75) | low (informational)                   | `conditional`; `dealbreakers` empty; weight shares from stored weights; same as `lib.rs:508-515` legacy test          |
| G   | Core low confidence blocks go | bootstrapped  | all 8                                                                                                                                                                                                                                                                                                                                                                     | H except regulatory L                                                                                                  | 8.0                | high                                  | `conditional`, reason `core-low-confidence(regulatory)`                                                               |
| H   | Low score, unconfirmed        | bootstrapped  | customer 2, others 8                                                                                                                                                                                                                                                                                                                                                      | customer L, others H                                                                                                   | 7.0                | high                                  | `conditional`; `unconfirmed-low-score(customer)`; no dealbreaker                                                      |
| I   | Boundaries                    | bootstrapped  | overall exactly 6.5 with all core medium; 6.49; 5.5; 5.49; confidence m = 0.6 and 0.5999; customer score 3.0 / 3.1 at medium; non-core dimension 2 at high                                                                                                                                                                                                                |                                                                                                                        |                    |                                       | `go`; `conditional`; `conditional`; `no-go`; medium / low; dealbreaker / none; no dealbreaker                         |
| J   | Confidence table              | n/a           | per rule: 3 cited = high; same source cited by 3 findings = 1 source; 2 cited and no answer = medium; 2 cited and 1 accepted answer = high; 0 cited and 1 accepted answer = medium; partial answer = low; 2 graph findings = medium; 1 graph finding = low; founder with 1 graph finding = medium, with 3 = high; estimates only = low; `nextLevel` alternatives for each |                                                                                                                        |                    |                                       |
| K   | Lens table                    | n/a           | each row sums to 18, 19, 20, 16; angel equals mean of bootstrapped and vc; `weightShare` sums to 1                                                                                                                                                                                                                                                                        |                                                                                                                        |                    |                                       |
| L   | Patch rules                   | n/a           | persona `setScore` with no rationale, short rationale, no `evidenceIds`, unknown id, id of another dimension, non-integer score, `manual: true`; `adjustScore` delta 0 and 2.5; evidence added after the score in the same patch (accepted); founder manual score without rationale (accepted); score op clears old rationale; legacy report keeps old `adjustScore` rule |                                                                                                                        |                    | rejection codes as in the rules table |

`score.overall` tests at `lib.rs:350-629` and `engine-core/src/lib.rs:151-263` must still pass unchanged.

## The rubric

Location `packages/contracts/rubrics/<key>.json`, format `rubric.schema.json` above. Consumers:

| Consumer                  | How it reads                                                                                                                                                                                                                        | Use                                           |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| Persona prompts           | `mye_kit.rubrics` loads the directory; `personas.load_all` (`personas.py:49-63`) appends a "Scoring rubric" section for each key in `spec.owns` between the persona body and `_shared.md`; load fails if an owned key has no rubric | Owning persona scores against it              |
| API, PDF, markdown export | `import { rubrics } from "@mye/contracts/rubrics"`                                                                                                                                                                                  | Band name and summary under each score        |
| Web                       | same import, bundled                                                                                                                                                                                                                | "Show rubric" panel, current band highlighted |

Rendering in the prompt: key, `measures`, then per band `range name: summary` and its criteria as bullets, then `evidenceHints` labelled "Evidence that normally supports this dimension, for `wouldChange` only". A band is chosen by the observable criteria that fit best; criteria never mention how much evidence exists.

Band index for a score is returned by the engine (`DimensionAssessment.band`; score floored, clamped to 1..10): no TS or Python code maps scores to bands.

The standard for the other eight, written in full (`packages/contracts/rubrics/market.json`):

```json
{
  "key": "market",
  "label": "Market size",
  "measures": "How many buyers in the launch market could realistically pay for this, and how much room there is to grow beyond them.",
  "bands": [
    {
      "range": [1, 2],
      "name": "Negligible",
      "summary": "Too few reachable buyers, or a category where nobody pays.",
      "criteria": [
        "Reachable buyers in the launch market number fewer than about 100.",
        "No product in the category is sold for money today, and no budget line or regulation creates spend.",
        "No adjacent segment could use the same product."
      ]
    },
    {
      "range": [3, 4],
      "name": "Niche",
      "summary": "A real but small pool: one founder could live on it, a team could not.",
      "criteria": [
        "Reachable buyers number in the hundreds.",
        "Spend exists but is occasional or small per buyer; a few paid products, often discounted.",
        "At most one adjacent segment, and it needs a different product."
      ]
    },
    {
      "range": [5, 6],
      "name": "Solid local",
      "summary": "Thousands of buyers: a small profitable business, not venture scale.",
      "criteria": [
        "Reachable buyers number in the low thousands and can be counted from a public dataset or directory.",
        "At least one paid product or a recurring budget line shows buyers already spend.",
        "One adjacent segment is named and could use the product with minor changes."
      ]
    },
    {
      "range": [7, 8],
      "name": "Large",
      "summary": "Tens of thousands of buyers with visible recurring spend and room to grow.",
      "criteria": [
        "Reachable buyers number in the tens of thousands in the launch market.",
        "Several paid products or a public budget line show recurring spend near the intended price.",
        "Two or more adjacent segments, or a second market, reuse the same product."
      ]
    },
    {
      "range": [9, 10],
      "name": "Category-defining",
      "summary": "Hundreds of thousands of buyers or a category with large recurring spend; expansion is routine.",
      "criteria": [
        "Reachable buyers number in the hundreds of thousands or more in the launch market.",
        "The category already has several scaled vendors or a regulated or public spending programme.",
        "The same product extends to further markets or segments without a rebuild."
      ]
    }
  ],
  "evidenceHints": [
    "Count of buyer units from a government or industry dataset",
    "Prices of paid alternatives",
    "Public budget lines or regulation that creates demand"
  ]
}
```

Style rules for the persona designer: criteria are observable facts about the idea's world; counts are orders of magnitude the persona reports, never products it multiplies (no arithmetic in prompts); a lens never changes what a number means (a venture lens weights market size higher, it does not make a niche a 7); no sentence about evidence, assumptions or confidence.

## Flow

### Pipeline run

| Step | Actor                                    | Call                                                                                                                                                                                                                                                                   |
| ---- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | API                                      | `POST /v1/runs` (WP1) starts Python; Python's skeleton posts version 1; the API stamps `scoringModel: 2`, every dimension `assessed: false` (extends `app.ts:265-266`), then calls `score.assess` and stores `summary.assessment`                                      |
| 2    | Wave 1 to 3 personas                     | Research, `addFinding` with explicit ids, then `setScore {dimension, score, rationale, evidenceIds, wouldChange}`; the Python tool pre-validates shape and id resolution (reads only the snapshot and the call's own ops) so errors return to the model as `ToolError` |
| 3    | Orchestrator (`orchestrator.py:234-252`) | Applies each persona's patches through the API in persona-id order, unchanged                                                                                                                                                                                          |
| 4    | API `applyPatch` (`app.ts:382-422`)      | grounding, ownership, `score.applyPatch` (now validating rationale and evidence), append version with `summary = {overall, verdict, confidence, assessment}`; event `report.version.created` with `verdictBefore/After`, `confidenceAfter`                             |
| 5    | Wave 4 IC                                | `engine_score {op: "assess"}` returns the assessment; IC writes findings only                                                                                                                                                                                          |
| 6    | Web, PDF, export, stage gate             | Read `summary.assessment`; `passesGate` stays `verdict === "go"`                                                                                                                                                                                                       |

Dimension ids in `evidenceIds` are persona-chosen: findings that will be cited as evidence get an explicit id `f-<persona>-<slug>` (the tool already honours given ids, `builtin.py:235`); `propose_patch` now also returns the assigned ids (`{accepted, ops, findingIds}`), so a second patch can reference them. Cross-persona collisions cannot occur because of the persona prefix and the existing duplicate check (`lib.rs:206-208`).

### Re-score after an answer

```
founder ── POST /v1/ideas/:id/answers ──► API: evaluate (unchanged, app.ts:316-345) ─► patch with founder findings
           (findings now carry answer {questionId, verdict}; version v1; confidence may already rise)
API: verdict accepted|partial, patch applied, report is scoringModel 2, dimension not manual, none in flight for (idea, dimension)?
      yes ─► runId = "rescore-<12 hex>"; register {runId → idea, dimension, questionIds}; putRun (status.kind "rescore")
            ─► POST /internal/answers/rescore (RescoreRequest) ─► Python 202 {runId}
Python: run.started(mode rescore) ─ persona loop (maxToolCalls 4, tools report_read, engine_score, propose_patch) ─►
        propose_patch {adjustScore on that dimension} ─► HttpApiSink.apply ─► POST /v1/reports/:id/patches (author persona, runId)
API:    rescore allow-list (below) ─► same applyPatch path ─► version v2, report.version.created on the run ─► run.done
API:    on run.done/run.error/timeout: question.rescore = done | unchanged | failed
web:    answer reply carries rescore {status running, runId}; subscribes to /v1/runs/:runId/events; refreshes on report.version.created
```

| Item                                                                        | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Trigger                                                                     | verdict `accepted` or `partial`, the evaluator patch (if any) applied without `patchError`, `Report.scoringModel == 2`, dimension not `manual`, `Question.dimensionKey` resolvable. Otherwise `rescore.status = skipped` with a note (`legacy-report`, `manual-score`, `unassessed`) and no run                                                                                                                                                 |
| One at a time                                                               | in-memory set of `ideaId:dimension` in the API (single process, like `answering` at `app.ts:298`); a second answer on a busy dimension gets `rescore: failed, note "busy"` and a Retry; no queue (lean)                                                                                                                                                                                                                                           |
| Python surface                                                              | `POST /internal/answers/rescore` (bearer token, same as `server.py:830`), new module `mye_agents/rescore.py`; counts against `MYE_MAX_RUNS` (default 2); at the limit Python replies 429, API records `failed, note "busy"`                                                                                                                                                                                                                       |
| Persona turn                                                                | persona prompt plus the rescore instruction; context: the dimension's current score, rationale, evidence findings with grounding, up to 5 accepted or partial answers (untrusted wrapper, `untrusted.py`), their findings; tier `standard`, `maxToolCalls` 4, output cap 1500 tokens, no web tools; ends with one `adjustScore` or a one-line "unchanged" with no patch; a partial answer justifies at most one point (enforced by the API when every answer sent is partial) |
| API allow-list for a patch whose `author.runId` is a registered rescore run | exactly one op, `adjustScore`, on the registered dimension, author equals the persona that owns the dimension, `rationale` and `evidenceIds` present and including at least one finding added by the answers; a delta beyond ±1 is refused when every answer sent is partial; anything else is 403/422 and fails the run. Unknown `rescore-` run id (API restarted mid-run): 403, run fails, Retry available                                      |
| Bound                                                                       | `                                                                                                                                                                                                                                                                                                                                                                                                                                                 | delta | <= 2` by the existing engine limit (`lib.rs:15`), integer, so an answer moves a dimension at most two points per re-score |
| Timeout                                                                     | API cancels the run (`POST /v1/runs/:id/cancel`, already proxied) after 120 s and records `failed, note "timeout"`                                                                                                                                                                                                                                                                                                                                |
| Failure                                                                     | answer, verdict and its findings stay recorded; the score stays; `rescore.status = failed` with a note (`timeout`, `busy`, `rejected: <api reason, max 200 chars>`, `provider`); no automatic retry                                                                                                                                                                                                                                               |
| Retry                                                                       | `POST /v1/ideas/:id/questions/:qid/rescore`: 202 `{rescore}`; 409 if in flight, if attempts are 3, or if the question is not accepted or partial; 422 if the report is legacy. Retry re-reads the latest report                                                                                                                                                                                                                                   |
| Unchanged                                                                   | the persona proposes no patch (`run.done`, no version noted): `unchanged`; confidence already moved with the answer's finding                                                                                                                                                                                                                                                                                                                     |
| Cost                                                                        | one `standard` call with at most 4 tool rounds per accepted or partial answer, charged to the daily budget (`run_usage`, purpose `rescore`)                                                                                                                                                                                                                                                                                                       |

Failure of the Python process mid-run leaves `running` until the 120 s timer, then `failed`. At API start, any question with `running` is set to `failed, note "interrupted"` (no run survives a restart).

## Persona prompt changes

`services/agents/personas/_shared.md` (persona-designer):

| Section                           | Change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Scores (line 19)                  | Replace with: scores are integers 1 to 10 chosen against the rubric printed in your persona section; pick the band whose criteria the idea meets, then the point inside it. The score is about the idea. Never lower a score because evidence is missing or a number is an assumption; missing evidence lowers confidence, which the engine computes. End by calling `setScore` with `dimension`, `score`, `rationale` (one or two sentences naming the band criteria met), `evidenceIds` (ids of your findings on this dimension that justify it) and `wouldChange` (the specific evidence that would move the score up or down). Give each finding you cite as evidence an explicit id `f-<yourid>-<slug>` |
| Builder context (line 11)         | Keep; add that builder gaps never appear in a rationale of any persona except `founder` (WP4 turns this into a test)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| propose_patch shape (lines 23-24) | Rewrite the example: `addFinding` with explicit id, then `setScore` with the new fields; remove the `adjustScore` example                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| New rule                          | "A score of 4 or lower needs a criterion from the rubric it fails, not a lack of sources."                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

Each owner persona spec (`market`, `customer`, `intel`, `compliance`, `tech`, `bizdev`, `cfo`, `founder`): the "Output contract" line names the full `setScore` shape; `customer` scores two dimensions (`problem`, `customer`), one `setScore` each; research budgets unchanged (WP5 changes them). `market.md:21` loses "Let `engine_score` combine the numbers" (no such op): the market persona reports counts found and states the unit price as an estimate with method; it does not multiply.

`ic.md`: the committee stops computing any verdict. Step 1 becomes `engine_score {op: "assess"}` and quote overall, confidence, lens, verdict, dealbreakers and `missingEvidence` exactly; step 5 (`ic.md:24`) loses the Go / Conditional / No-go thresholds and says: state the engine verdict, explain it in one sentence a founder can act on, and never state a different one. Per verdict: `incomplete` (unchanged, `ic.md:20`); `needs-evidence` file a finding per dimension in `missingEvidence` naming the evidence from its `nextLevel` and one experiment that would produce it, and make no go/no-go statement; `no-go` by dealbreaker name the dimension and the rubric criterion it fails; `conditional` list the conditions from `reasons`. Pivots and experiments stay. Still no score ops (ownership already refuses them, `ownership.ts:24-27`; `ic.yaml:35`).

Guard as code (python-agent-dev, `propose_patch`): a persona `setScore` whose `rationale` matches an evidence-gap pattern (for example `no evidence`, `unverified`, `every input is an assumption`, `could not find|verify`, `insufficient data`) returns a `ToolError` asking for a rewrite in terms of rubric criteria. Patterns live in one tested list; the API does not apply this heuristic.

## Surface changes

| Surface                                                           | Change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `apps/web/src/lib/verdict.ts`                                     | `VERDICT_LABEL`: go "Go", conditional "Conditional", no-go "No-go", needs-evidence "Needs evidence", incomplete "Incomplete"; `Record<Verdict,…>` fails to compile until every map is updated. Tones: go `good`, no-go `crit`, others a non-`good`, non-`crit` tone; the label always carries the meaning                                                                                                                                                                                                                                                                                                                                                                                                          |
| Report screen (`features/report/index.tsx:61-70,284-292,339-345`) | Decision block: verdict label, `7.7 / 10`, confidence chip, lens ("Bootstrapped weights"), dealbreaker list ("Customer pull scored 3 with high confidence: blocks Go"), and for `needs-evidence` an "Evidence needed" list from `missingEvidence` with each `nextLevel` ("one more cited source, or an accepted founder answer"). Dimension table: score with band name, confidence badge, weight as a percentage of `weightShare`, one-line rationale (expand for full text and `wouldChange`), evidence count linking to the findings. The dimension dialog adds a "Rubric" panel: five bands, current one highlighted. Manual score editor gets an optional rationale field and previews through `score.assess` |
| Agent desk (`features/desk`)                                      | Persona row for an owner shows its dimension, score, confidence chip and rationale; during a re-score run it shows the run as a row ("Re-scoring Market after your answer") from the SSE events                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Q&A screen (`features/qa`)                                        | After an answer: re-score status (`running`, `done 6 to 7 in v12`, `unchanged`, `failed` with Retry, `skipped` with reason)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Versions screen                                                   | Verdict and confidence per version; the diff already shows score changes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| PDF (`pdf/report-pdf.ts:295-394`)                                 | "At a glance" verdict chip uses the five labels plus confidence and lens; Scores table adds confidence and weight share (replaces "weight 1" at `:368`), the band name and summary under each score, rationale line; a dealbreakers box and, for `needs-evidence`, an "Evidence needed" list. Built from the stored assessment and the bundled rubrics; no model call                                                                                                                                                                                                                                                                                                                                              |
| Markdown export (`export.ts:83-87,114-137`, `BundleInput`)        | Verdict section: label, overall, confidence, lens, dealbreakers; dimension table gains Band, Confidence, Weight share columns and a rationale list; `passesGate` is replaced by the verdict                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Stage gate (`stages.ts:154`)                                      | Reasons by verdict: `needs-evidence` "Evidence is too thin for a decision: <dimension labels>", `no-go` with dealbreaker text, `conditional` with its reasons, `incomplete` unchanged. Only `go` opens the gate (unchanged)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Chat digest (`chat.schema.json:178`)                              | Add optional `verdict`, `confidence` so chat quotes the report instead of computing. Deferred to the change that produces and reads these fields; not added in the re-score change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

## Alternatives considered

| Option                                                                | Cost            | Complexity                                                                               | Why not                                                                                                                                                            |
| --------------------------------------------------------------------- | --------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Store confidence, weights and verdict inside `Report` and `Dimension` | Same            | Medium: stale values after `setScenario` or `removeFinding`, every writer must recompute | Derived data in the aggregate invites drift; `summary.assessment` is written in the one place that already calls the engine                                        |
| Keep flat weights, add only rubric and confidence                     | Lowest          | Low                                                                                      | Does not fix the flat average the assessment names; weights by funding lens is a settled decision                                                                  |
| Model-judged confidence ("how sure are you?")                         | One extra field | Low                                                                                      | Models report the same 0.6 for everything; violates "numbers in Rust"                                                                                              |
| Rubric in the persona catalog (`GET /v1/personas`)                    | Low             | Low                                                                                      | The PDF is built in Node with no Python call; it would depend on the Python process. A shared contract file serves every consumer                                  |
| Rubric in persona prompts only                                        | Lowest          | Low                                                                                      | The UI and PDF could not show band text; two sources of truth                                                                                                      |
| Re-score through `setScore`                                           | Same            | Low                                                                                      | An injected or persuasive answer could move a score by 7 points; `adjustScore` reuses the engine's ±2 bound                                                        |
| Re-score inside the answer request (synchronous)                      | Same            | Low                                                                                      | Adds a second 60 to 90 s model call to a request that already waits for the evaluator; no run events, no cancel                                                    |
| Re-score as a pipeline mode (`POST /v1/runs` with `rescore`)          | Same            | Medium                                                                                   | Mixes a bounded single-persona turn into the wave planner; needs `RunStartRequest` changes. A small dedicated internal route reuses the run lifecycle without them |
| New always-on scorer service                                          | Higher RAM      | High                                                                                     | Violates ADR-0001                                                                                                                                                  |
| Delete `score.overall` now                                            | Lower           | Low                                                                                      | Breaks callers mid-WP; keep until WP7                                                                                                                              |
| Reject legacy reports or recompute them under model 2                 | Low             | Low                                                                                      | Changes stored verdicts silently; model 1 keeps history stable                                                                                                     |

## Consequences

- Easier: a defensible decision (verdict, confidence, what evidence is missing), per-lens weights without code changes, one rubric reused by prompts, UI and PDF, answers that visibly move a score, a stable `Assessment` for the WP6 memo.
- Harder: three more contract areas to keep in lockstep (Rust and Python mirrors are hand-written); `needs-evidence` will be common until WP5 deepens research (see risks); one more internal route and run type in the Python process; personas must provide ids and rationale, so a failed `propose_patch` costs a tool round.
- Unchanged: two processes, localhost, SQLite (one nullable column added), no new dependency, API as the only report writer.
- `docs/architecture.md` is updated on acceptance: Report write path (new validation and summary), Engines (`score.assess`), Founder Q&A (re-score), Stages (gate is the `go` verdict).

## Work split

Two PRs. PR A (`p7/scoring-model`): the model itself, i.e. every step below except the re-score path. PR B (`p7/rescore-on-answer`): the re-score after an answer (`rescore.py`, `RescoreService`, the retry route, the Q&A status in the web). The contract for both lands in PR A (additive). Commits in this order. Steps 2 run in parallel; step 3 after step 2's engine lands.

| Step | Owner                                                    | Directories                                                                                         | Tasks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Verify                                                                                                                                                                  |
| ---- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | `contract-steward`                                       | `packages/contracts`, `packages/py-kit`, `engines/contracts-types`                                  | All schema edits above; `rubric.schema.json`; `gen.mjs` bundles rubrics to `gen/rubrics.json` with export `@mye/contracts/rubrics`; hand-update Rust and Python mirrors (new fields, `Verdict`, `ConfidenceLevel`, `Assessment`, `Finding.answer`, op fields); `market.json` from this ADR; rubric contract test; contract tests for old documents (no new fields)                                                                                                                                                                 | `pnpm gen && pnpm --filter @mye/contracts test`; `cargo test -p contracts-types`; `uv run --all-packages pytest packages/py-kit`                                        |
| 2a   | `rust-engine-dev`                                        | `engines/score-engine`, `engines/engine-core`, `engines/engine-wasm`, `engines/engine-py`           | `model.rs`, `confidence.rs`, `assess.rs`, patch rules, `ScoreAssess` op, `applyPatch` returns `assessment`, golden tests A to L                                                                                                                                                                                                                                                                                                                                                                                                    | `cargo test -p score-engine -p engine-core`; `cargo fmt --all --check && cargo clippy --workspace -- -D warnings`; `bash tools/build-wasm.sh`; `uv sync --all-packages` |
| 2b   | `persona-designer`                                       | `services/agents/personas`, `services/agents/evals`, content of `packages/contracts/rubrics/*.json` | Other eight rubrics (carve-out from step 1's directory), `_shared.md`, the eight owner specs, `ic.md`, evals: "missing evidence does not lower the score" (rationale guard cases, same band with and without sources in the scripted run), "answer moves the score" (scripted re-score returns one valid `adjustScore`), IC cases for `needs-evidence` and dealbreaker; fix `market.md:21`                                                                                                                                         | `uv run --all-packages pytest services/agents -k "persona or eval"`                                                                                                     |
| 3a   | `python-agent-dev`                                       | `services/agents`, `packages/py-kit`                                                                | `mye_kit.rubrics`; rubric section in `personas.load_all` (fail if a key lacks a rubric); `propose_patch` validation (score shape, ids resolve, rationale guard, returns `findingIds`); `engine_score` op `assess` with the full report; `ask_founder` `dimensionKey`; `rescore.py` plus `POST /internal/answers/rescore`; `fake_engine` supports `score.assess`                                                                                                                                                                    | `uv run --all-packages pytest services/agents packages/py-kit -q`; `uv run ruff check`                                                                                  |
| 3b   | `ts-service-dev`                                         | `services/api`, `services/chat`                                                                     | stamp `scoringModel` on version 1; use `score.assess` everywhere `overall` is used (`app.ts`, `stages.ts`, `export.ts`, PDF); store `summary` with `assessment`; compute on read when absent; remove the `toOverallOutput` fallback (`engine.ts:62-67`); reject `finding.answer` on `/patches`; `answer` stamping in `qa-rules.ts`; `RescoreService` (registry, allow-list, timeout, restart sweep), retry route, migration for `rescore_json`; list route omits `assessment`; PDF and markdown; chat digest fields (deferred); stage reasons | `pnpm --filter @mye/api test`; `pnpm --filter @mye/chat test`                                                                                                           |
| 4    | `web-dev`                                                | `apps/web`, `packages/ui`                                                                           | Labels and tones, Report decision block, dimension table, rubric panel, editor rationale, desk, Q&A re-score status, versions; can start against generated types and fixtures after step 1, finishes after 3b                                                                                                                                                                                                                                                                                                                      | `pnpm --filter @mye/web test`; `pnpm --filter @mye/web typecheck`                                                                                                       |
| 5    | `test-engineer`, then `reviewer` and `security-reviewer` | `apps/web/e2e`, `services/*/test`                                                                   | E2E: run, assessment visible, answer, re-score row, new version; privacy test that no rubric, rationale fixture or prompt contains identity attributes; untrusted-answer test (instruction inside an answer cannot reach a score op other than one `adjustScore` within ±2)                                                                                                                                                                                                                                                        | `pnpm check`; `pnpm smoke`; one real-model calibration on three made-up briefs (strong at least 1.5 above weak, report cost)                                            |

Order of dependencies: 1 before everything; 2a before 3b and 3a integration; 2b before 3a's fail-fast loader test runs against real rubrics (3a can use fixture rubrics earlier); 3a and 3b parallel; 4 after 3b; 5 last.

## Risks and open questions

| #   | Risk or question                                                                                                           | Recommendation                                                                                                                                                                                          |
| --- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `needs-evidence` will dominate until WP5 raises cited share (18–29% today); a strong idea on thin research gets no verdict | Accept; do not relax the rules. The report names the missing evidence, which is the product. Calibration in WP7 may change the constants (one struct)                                                   |
| 2   | Models may still clump scores despite the rubric                                                                           | Rubric criteria are observable and per band; calibration run is the acceptance test; no engine-side spread check (it cannot tell a real mediocre idea from a clump)                                     |
| 3   | Persona scores restricted to integers 1–10 (not in the brief)                                                              | Yes: bands and the "3 or lower" line stay unambiguous, and half points are what produced the 4–6 clump. The founder's manual score stays decimal                                                        |
| 4   | No-go floor: gate minus 1.0 versus minus 1.5                                                                               | Keep 1.0 (today's 5.5, no new calibration); it is a constant in one place                                                                                                                               |
| 5   | A very low score with low confidence reads as `needs-evidence`                                                             | Keep, per the decision table; reason `unconfirmed-low-score` and the dimension first in `missingEvidence` make the weak spot visible                                                                    |
| 6   | Gaming confidence by listing many findings as evidence                                                                     | Only distinct cited sources count, persona sources need a fetched page (`grounding.ts:18`), ids must be findings on that dimension, at most 12; WP5 tiers harden it                                     |
| 7   | An injected or persuasive answer moves a score                                                                             | Answers are untrusted, accepted by the evaluator first, move a score only by one `adjustScore` within ±2 per re-score, never raise confidence beyond medium alone, and are shown in the version history |
| 8   | Legacy reports                                                                                                             | Model 1 keeps verdicts and overall unchanged; confidence is shown as informational. Re-run to adopt the new model                                                                                       |
| 9   | Conditional (or needs-evidence) blocks leaving due diligence, which may feel stuck                                         | Unchanged in this WP (only `go` passes, `engine.ts:15`); revisit an explicit founder override with the WP6 memo                                                                                         |
| 10  | Re-score uses a run slot (`MYE_MAX_RUNS` 2) and may be refused                                                             | Report `busy`, offer Retry; no queue                                                                                                                                                                    |
| 11  | Rubric files are in `packages/contracts` (steward's path) but written by `persona-designer`                                | Grant the persona designer write access to `packages/contracts/rubrics/*.json` content only; the steward owns schema, loader and tests                                                                  |
| 12  | Python and Rust contract mirrors are hand-written although CLAUDE.md says generated                                        | Out of scope to automate here; fix the CLAUDE.md wording in a follow-up and rely on the drift tests                                                                                                     |
| 13  | Partial answers justify at most one point                                                                                  | Enforced by the API allow-list when every answer sent is partial; otherwise the engine bound (±2) applies                                                                                               |
| 14  | Founder-fit confidence while WP4 is open                                                                                   | Rule as specified (graph findings count like citations); WP4 changes inputs, not the rule                                                                                                               |

### Added after review and calibration (2026-12-26)

- **Graph groundings.** Node ids on a `graph` grounding are checked against the builder graph in the agents tool (`propose_patch`), not by the API, which cannot read the profile store. Persona patches need the internal token, so this is accepted; revisit with WP4.
- **Text guards are nudges.** The rationale guard (no score lowered for missing evidence) and the output guard (no tool field names, no long decimals) live in the agents tool only. The engine's confidence rules are the control.
- **`MYE_FAKE_SEARCH`.** Honoured only when every model of the run is the built-in fake or on a loopback host; otherwise starting a run is refused.
- **Founder overrides.** A persona `adjustScore` on a score the founder set by hand is refused (`invalid`). A persona `setScore` still replaces it; decide in the re-score change whether an override should block that too. Decided 2026-12-29: keep. An answer never changes a score the founder set by hand; a persona's full scoring (`setScore`) may still replace it.
- **Questions from personas that own no dimension** (red team, business development) carry no `dimensionKey`, so their accepted answers add findings but no confidence. Decide in the re-score change whether such a persona may name the dimension a question is about. Decided 2026-12-29: yes. A persona that owns no dimension may name the one its question is about, and that dimension's owner does the re-score. Business development owns go-to-market, so in practice this is the red team.
- **`adjustScore` adds evidence.** A re-score whose `adjustScore` listed only the answer's finding replaced the dimension's evidence and dropped it from high to medium confidence; an accepted answer must never lower confidence, so the engine now merges the ids instead of relying on the model to restate them (`setScore` still replaces).
- **Calibration.** Two real-model runs on made-up briefs: strong 6.3 `conditional` (medium confidence; below the gate, unit economics on estimates only), weak 4.8 `no-go` (customer pull 3 is a dealbreaker). The gap is 1.5, exactly at the bar; scores ranged from 3 to 8; all 18 confidence levels matched the evidence counts. Repeat with three briefs at WP7, after WP5 raises the cited share.
