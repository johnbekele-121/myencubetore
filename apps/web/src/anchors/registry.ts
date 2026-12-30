// Registry of anchor areas this app uses, who owns them, and the static anchors of the shell.
// Add a row here when a screen introduces a new area or fixed id. Tested against the contracts pattern.
import { anchor, ANCHOR_AREAS, type Anchor, type AnchorArea } from "@mye/contracts";

export interface AnchorEntry {
  /** Where it appears (feature or "shell"). */
  owner: "shell" | "chat" | "workspace" | "intake" | "desk" | "report" | "versions" | "qa" | "stages" | "settings" | "profile";
  /** id (and sub) grammar for humans. */
  shape: string;
  note: string;
}

export const ANCHOR_REGISTRY: Partial<Record<AnchorArea, AnchorEntry[]>> = {
  stage: [{ owner: "shell", shape: "stage:<id>", note: "left-nav stages: workspace, desk, report, versions, qa, prototype, plan, launch" }],
  tab: [
    { owner: "shell", shape: "tab:<id>", note: "top-bar tabs: settings, profile" },
    { owner: "report", shape: "tab:<id>", note: "report tabs: summary, market-size, ..., sources, qa" },
    { owner: "chat", shape: "tab:chat-mode-<mode>", note: "chat mode selector: chat, agent, multi, nav (the grammar has no chat area)" },
    { owner: "profile", shape: "tab:profile-facts | tab:profile-import | tab:profile-graph | tab:profile-coverage | tab:profile-context | tab:profile-questions", note: "profile screen tabs" },
  ],
  btn: [
    { owner: "chat", shape: "btn:open-chat | btn:close-chat", note: "toggle the chat panel (open-chat lives in the top bar). Other chat controls (input, send, cancel, allow, skip, stop) carry anchors but the executor refuses them; see anchors/writes.ts" },
    { owner: "workspace", shape: "btn:new-idea", note: "open the new-idea form" },
    { owner: "workspace", shape: "btn:create-idea", note: "new-idea dialog Continue: create the idea (POST) and open its brief" },
    { owner: "workspace", shape: "btn:open-brief:<ideaId>", note: "open the idea's brief page: Continue brief on a draft row, Edit brief / Complete the brief in the details panel (navigation only)" },
    { owner: "intake", shape: "btn:start-run", note: "brief page, ready state: start due diligence for the idea (POST /v1/runs)" },
    { owner: "intake", shape: "btn:intake-next", note: "brief page: send the open answers and get the next questions (Save answer while editing)" },
    { owner: "intake", shape: "btn:intake-finish | btn:intake-restart", note: "brief page: skip the remaining optional items; start over (opens a confirm dialog, clears the brief)" },
    { owner: "intake", shape: "btn:intake-edit:<questionId> | btn:intake-cancel", note: "brief page: reopen an answered question; cancel the edit (view only)" },
    { owner: "intake", shape: "btn:rerun-copy", note: "brief page, ready state of an idea that has a report: create a copy and open its brief (POST)" },
    { owner: "workspace", shape: "btn:show-idea:<id> | btn:edit-idea | btn:cancel-edit-idea | btn:show-original", note: "open an idea's details panel (id is the idea id); edit form open and close; reveal the original text (all read-only)" },
    { owner: "workspace", shape: "btn:save-idea | btn:tidy-idea", note: "save the edited title and summary (PATCH); regenerate them with the model (digest call)" },
    { owner: "qa", shape: "btn:retry-rescore:<questionId>", note: "Q&A status line of a failed re-score: try the re-score again (a write; ':' in ids becomes '_')" },
    { owner: "desk", shape: "btn:cancel-run", note: "cancel the running run" },
    { owner: "versions", shape: "btn:show-change", note: "show diff" },
    { owner: "report", shape: "btn:approve-prototype", note: "approve the gate and move to Prototype" },
    { owner: "report", shape: "btn:export-pdf", note: "download the report as a PDF (read-only, no confirmation)" },
    { owner: "report", shape: "btn:show-rubric:<dimensionKey>", note: "dimension page: show or hide the rubric (the five bands, the current one marked); view-only" },
    { owner: "report", shape: "btn:edit-score-<key>", note: "try a new score for a dimension (engine preview)" },
    { owner: "profile", shape: "btn:import-profile | btn:merge-facts | btn:merge-submit", note: "import pasted text; open and submit the merge box" },
    { owner: "profile", shape: "btn:confirm-fact:<id> | btn:remove-fact:<id>", note: "fact ids are <prefix>_<hex>; other characters map to -" },
    { owner: "profile", shape: "btn:retry-document:<id> | btn:delete-document:<id> | btn:show-document:<id>", note: "imported document rows; ids are d_<hex>. show-document only reveals the kept text (read-only); retry and delete are writes" },
    { owner: "profile", shape: "btn:answer-question:<qid> | btn:dismiss-question:<qid>", note: "Needs your input card: save the chosen or typed answer; skip the question. Both are writes (qid is q_<hex>)" },
    { owner: "stages", shape: "btn:generate-prototype | btn:edit-prototype | btn:save-prototype", note: "prototype screen: generate or regenerate (model call), edit mode, save (PUT)" },
    { owner: "stages", shape: "btn:generate-plan | btn:edit-plan | btn:save-plan", note: "build plan screen: generate or regenerate (model call), edit mode, save (PUT)" },
    { owner: "stages", shape: "btn:move-stage", note: "move to the next stage (all three stage screens)" },
    { owner: "stages", shape: "btn:export-zip | btn:export-markdown", note: "download the launch bundle" },
    { owner: "settings", shape: "btn:test-connection:<providerId> | btn:save-settings", note: "settings actions" },
  ],
  qa: [{ owner: "qa", shape: "qa:<questionId>", note: "question card (':' in ids becomes '_')" }],
  "qa-input": [{ owner: "qa", shape: "qa-input:<questionId>", note: "answer textarea" }],
  "qa-submit": [{ owner: "qa", shape: "qa-submit:<questionId>", note: "submit the answer" }],
  intake: [
    { owner: "intake", shape: "intake:<questionId>:<optionValue>", note: "choice chip of an open question (radio or checkbox); questionId is q1..q99, optionValue is the option's value (a country code for a country quick pick)" },
    { owner: "intake", shape: "intake:<questionId>:other", note: "free-text input of an open question (type)" },
    { owner: "intake", shape: "intake:<questionId>:country", note: "full country select of a country question (select by ISO code)" },
  ],
  scn: [{ owner: "intake", shape: "scn:market:country | scn:funding:<f>", note: "brief summary card: market country select (select by ISO code) and funding chips (bootstrapped, angel, vc, grant); both save through PATCH /v1/ideas/:id" }],
  profile: [
    { owner: "profile", shape: "profile:<qid>:<optionValue>", note: "choice of an open profile question (select only, view-only)" },
    { owner: "profile", shape: "profile:<qid>:other", note: "free-text answer of an open profile question (type, a write)" },
  ],
  "graph-node": [{ owner: "profile", shape: "graph-node:<id>", note: "knowledge graph node (focusable)" }],
  coverage: [{ owner: "profile", shape: "coverage:<capability> | coverage:founder-fit", note: "coverage plan row and founder fit" }],
  persona: [{ owner: "desk", shape: "persona:<id>", note: "agent desk card" }],
  dim: [{ owner: "report", shape: "dim:<key>", note: "dimension row of the report table" }],
  kpi: [{ owner: "report", shape: "kpi:overall", note: "overall score in the decision block" }],
  verdict: [{ owner: "report", shape: "verdict:gate", note: "verdict in the decision block (Go, Conditional, No-go, Needs evidence, Incomplete)" }],
  finding: [{ owner: "report", shape: "finding:<persona>:<n>", note: "finding row" }],
  source: [{ owner: "report", shape: "source:<n>", note: "source row" }],
  assumption: [{ owner: "report", shape: "assumption:<id>", note: "assumption row" }],
};

export const areasInUse = (): AnchorArea[] => ANCHOR_AREAS.filter((a) => ANCHOR_REGISTRY[a]);

/** Fixed anchors rendered by the shell (nav). Single source for nav + tests. */
export const SHELL_ANCHORS = {
  stage: {
    workspace: anchor("stage", "workspace"),
    desk: anchor("stage", "desk"),
    report: anchor("stage", "report"),
    versions: anchor("stage", "versions"),
    qa: anchor("stage", "qa"),
    prototype: anchor("stage", "prototype"),
    plan: anchor("stage", "plan"),
    launch: anchor("stage", "launch"),
  },
  tab: {
    settings: anchor("tab", "settings"),
    profile: anchor("tab", "profile"),
  },
} as const satisfies Record<string, Record<string, Anchor>>;
