# Phase 7: Decision-grade due diligence

**Goal.** A report a founder or investor can act on: a clear decision, the reasons for it, how sure the evidence is, and what would change it. Scores must separate strong ideas from weak ones, an unclear idea must never be scored, and the founder profile must inform founder fit per idea without moving other scores.

Loop: [LOOP.md](LOOP.md). Branches: `p7/<wp-slug>`, one PR per WP, squash-merged when every CI check is green. Workers: `sonnet` for building, `haiku` for scouts and mechanical edits. Each WP is verified in the running app (isolated data) before its PR; WPs that change model behaviour also get one real-model check on a made-up idea.

## Why (assessment of 2026-12-26)

Measured on seven local reports, the persona prompts and the engines:

- **Scores do not discriminate.** A deliberately meaningless test idea got a full report and scored 5.0, above two real ideas. 79% of all dimension scores fall between 4 and 6; none is above 7. The gate (6.5, flat average of nine equal dimensions) is nearly unreachable.
- **No rubric.** Personas pick a 0–10 number with no definition of the scale.
- **Missing evidence is scored as a weak idea.** Score rationales cite "every input is an assumption" as the reason for a low score.
- **No intake.** Any text starts a run. Customer, payer, price and traction are never asked before analysis.
- **Founder answers never move a score.** Each report ends with about nine open questions; answering adds findings only.
- **Thin, unrepeatable research.** About 15 searches and 9–10 undated sources per run, 39% of fetches fail, 18–29% of findings are cited. Two runs of one idea found different competitors and scored up to 1.5 points apart.
- **The red team rarely files.** Two findings in one run, none in two others, counted as success.
- **Founder fit is a constant.** Every idea is matched against the same `_default` requirement list, so founder fit is identical for every idea and lifts each overall by 0.16–0.26. The profile read (`graph_query`) fails with "tool result too large" for tech, bizdev and cfo.
- **The report is fragments.** 68–79 one-line findings; the committee's verdict, pivots and experiments are untyped findings; unrounded numbers and raw engine field names appear in prose.

## Scope

In: guided idea intake, scoring model, evidence depth and reuse, founder fit per idea, profile clarification questions, the investment memo (report top and PDF lead).
Out: new stages, multi-user, new providers, dimension set changes (the nine dimensions stay; weights and rubric change).

## Decisions (settled with the user)

- Adding an idea is a conversation: the assistant asks questions with choices (free text always possible), fills a brief, and the run starts once the brief is ready and the founder confirms.
- After a profile import, unclear or conflicting information becomes questions; the answers are mapped back into the profile.
- Rubric per dimension; confidence reported separately from score; weights and dealbreakers instead of a flat average; scores are re-evaluated when the founder answers.
- The written summary is produced once at the end of each run, stored in the report, shown at the top of the Report screen and leads the PDF, followed by the full appendix. No model call at export time.

## Non-negotiables

Root `CLAUDE.md` rules: contract-first; only `services/api` writes reports; no arithmetic in prompts or agent code (confidence, weights, verdicts and coverage are engine ops); grounding on every finding; no identity attributes in any schema, prompt, question, log or fixture; private-tier profile values reach agents only as derived numbers. Founder text, answers and web content are untrusted data in every prompt. Fixtures use made-up ideas and profiles only.

## Work packages

### WP1 Guided idea intake (`p7/idea-intake`)

Owners: `contract-steward`, `python-agent-dev`, `ts-service-dev`, `web-dev`.

- **Contract** (`ideas.schema.json`): `IdeaBrief` (problem, customer, payer, solution, revenueModel, stage, traction, differentiation, whyNow; each a short string or `unknown`), `IntakeQuestion` (id, field, text, kind `single | multi | text`, 2–5 options with label and description, free text always allowed), `IntakeTurnRequest` / `IntakeTurnResponse` (status `ask | ready | unclear`, 1–3 questions, the brief so far, missing fields). `RunStartRequest` gains `brief`.
- **Agents**: `POST /internal/ideas/intake`, stateless: raw text, scenario and brief so far in; next questions or a ready brief out. Asks about market and funding too (they leave the form). At most 8 questions per idea. Options are concrete and specific to the idea; optional fields offer "I don't know yet", recorded as `unknown`. Deterministic fake mode.
- **API**: brief, transcript and intake status stored on the idea (new migration); `POST /v1/ideas/:id/intake` answers a question and returns the next; `POST /v1/runs` refuses (409) without a ready brief. Old ideas keep working through "Complete the brief".
- **Pipeline**: every persona's first message carries the brief; unknown fields are listed as unknown, never guessed.
- **Web**: "New idea" becomes a chat: the founder's message, then assistant questions as choice chips (single or multi) with an "Other" text field, progress ("3 of 6"), editable earlier answers, a brief summary card, and "Start due diligence". The question card is a `packages/ui` primitive (WP5 reuses it). Reload resumes at the same question.

Acceptance: a meaningless idea gets `unclear` and a clarifying question, never a run; a clear one-line idea reaches a ready brief in 3–8 questions; required fields are problem, customer, payer, market, funding; E2E covers idea → answers → edit → start → agent desk.

### WP2 Scoring model (`p7/scoring-model`)

Owners: `architect` (ADR-0002), `contract-steward`, `rust-engine-dev`, `python-agent-dev`, `persona-designer`, `ts-service-dev`, `web-dev`.

- **Rubric**: five anchored bands per dimension (what 1–2, 3–4, 5–6, 7–8, 9–10 mean), in contract data, shown to the owning persona and in the UI.
- **Score with rationale**: `setScore` gains `rationale`; a persona score without one is rejected.
- **Confidence** (engine op): `low | medium | high` per dimension from its evidence (cited and founder-evidenced findings against estimates), and an overall confidence. Personas are told that missing evidence lowers confidence, not the score.
- **Weights by funding lens** (engine data): bootstrapped, angel, vc, grant. Shown in the report.
- **Dealbreakers** (engine): a core dimension at or below 3 with medium or high confidence blocks Go, whatever the average.
- **Verdict** (engine): `go | conditional | no-go | needs-evidence | incomplete`. `needs-evidence` when the score is carried by low-confidence dimensions.
- **Answers re-score**: an accepted or partial answer triggers a re-score turn for the persona that owns the dimension; the version history shows the change.
- API, PDF and web show score, confidence, weight, rationale, dealbreakers and the new verdicts.

Acceptance: engine golden tests for confidence, weights, dealbreakers and each verdict; evals for "missing evidence does not lower the score" and "answer moves the score"; real-model calibration on three made-up briefs (strong, weak, unclear): strong scores at least 1.5 above weak, unclear never runs.

### WP3 Profile clarification questions (`p7/profile-questions`)

Owners: `contract-steward`, `python-agent-dev` (services/profile), `ts-service-dev` (proxy), `web-dev`. Can run alongside WP2.

- **Contract** (`profile.schema.json`): `ProfileQuestion` (id, documentId, factIds, kind `conflict | ambiguous | duplicate | unclear-type | missing-detail`, text, 2–4 options each carrying a resolution, free text allowed, status `open | resolved | dismissed`).
- **Profile service**: after extraction, a review pass over the new facts and the existing graph raises questions. Choice answers apply their resolution deterministically (keep, merge, retype, edit level, drop). Free-text answers are re-mapped by the model into fact edits, validated by the schema and the sensitivity filter. A pending fact under an open question cannot be confirmed; confirmed facts keep counting until an answer changes them.
- **Web**: "Needs your input" on the Profile screen with a count in the navigation, using the WP1 question card.

Acceptance: a made-up import with two conflicting statements yields one question with choices; answering resolves it and updates the facts; no question or stored answer contains an identity attribute; reload-safe.

### WP4 Founder fit per idea (`p7/founder-fit`)

Owners: `contract-steward`, `rust-engine-dev`, `python-agent-dev`, `persona-designer`.

- Requirements are derived per idea from the brief (capability, need, critical, reason) using the fixed capability vocabulary, stored in the report, and passed to `graph.coverage`; the engine computes coverage and founder fit. `_default` is used only when no brief exists.
- `graph_query` returns a bounded summary (capabilities, gaps, capacity, derived finance), never an oversized graph.
- Personas other than `founder` may use builder facts for staffing actions only; a test asserts no non-founder score rationale cites the builder.

Acceptance: two different made-up briefs give different requirement lists and different founder-fit values for the same profile; `graph_query` succeeds on a large profile.

### WP5 Evidence depth and repeatability (`p7/evidence`)

Owners: `python-agent-dev`, `persona-designer`, `contract-steward`, `ts-service-dev`.

- Research budget raised for researchers; sources carry `accessedAt`, `publishedAt` when known and a tier (primary, secondary, tertiary) assigned by rule.
- An idea-level source library: later runs of the same idea start with the sources and named competitors already found.
- The red team must file findings (strict filing applies) and each finding names the dimension it attacks.
- Patch validation rejects prose with raw engine field names or unrounded numbers, with a tool error that asks for a rewrite.

Acceptance: a second run of one idea keeps every competitor the first run found; a red team that files nothing fails; real-model check shows more cited findings than the phase baseline.

### WP6 Investment memo (`p7/memo`)

Owners: `contract-steward`, `python-agent-dev`, `ts-service-dev`, `web-dev`.

- **Contract**: `memo` on the report: decision (verdict, overall, confidence, lens), one-line thesis, reasons, dealbreakers, ranked risks, what must be true, unit-economics table (base and stress, from engine outputs), competitors, next experiments (action, duration, cost, kill criterion), open questions. Every point references finding ids.
- **Agents**: one call at the end of the run writes the memo from the report; the API validates it (references exist, numbers appear in the report) and stores it through a patch op. "Refresh memo" after answers.
- **Web and PDF**: the Report screen opens on the memo; the PDF's first pages are the memo, then the appendix.

Acceptance: validation rejects an unreferenced point and an invented number; PDF pages rendered and checked by eye; E2E reads the memo after a run.

### WP7 Exit (`p7/exit`)

Re-run the reference ideas and the calibration set on the real model, record before and after (score spread, cited share, repeatability, founder fit per idea) in `docs/delivery/progress/phase-7.md`.

## Order

WP1 → WP2 and WP3 in parallel → WP4 → WP5 → WP6 → WP7.

## Cost notes

New model calls: intake (a few thousand tokens per idea), profile review (per import), re-score turns (one persona per accepted answer), memo (one call per run). Deeper research raises a full run's tokens by an estimated 30–50%. Real-model checks during delivery are limited to made-up ideas and reported with their cost in each PR.

## Exit gate

`pnpm check`, `pnpm smoke`, `pnpm smoke:settings`, persona evals, E2E (MVP flow with guided intake, responsive gate), the calibration result above, and every WP verified in the running app.
