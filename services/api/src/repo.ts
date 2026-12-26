import type { PartialScenario, Report, ReportPatch } from "@mye/contracts";
import type { Idea, IntakeRecord, IntakeSnapshot, Stage, StoredVersion, VersionSummary } from "./types.js";

export class ConflictError extends Error {}

export interface IdeaFields {
  title?: string;
  summary?: string;
  scenario?: PartialScenario;
}

export interface Repo {
  /** `intake` stores the transcript with the idea (a copy of another idea); the idea's intake fields come from `idea`. */
  createIdea(idea: Idea, intake?: IntakeRecord): Promise<void>;
  /** Sets the given fields (`scenario` is merged into the stored one: it sets values, never unsets); null when the idea does not exist. */
  updateIdea(userId: string, ideaId: string, fields: IdeaFields): Promise<Idea | null>;
  /** The intake transcript; null when the idea does not exist or has none. */
  getIntake(userId: string, ideaId: string): Promise<IntakeRecord | null>;
  /** Replaces status, brief, scenario and transcript together (null clears). False when the idea does not exist. */
  saveIntake(userId: string, ideaId: string, s: IntakeSnapshot): Promise<boolean>;
  getIdea(userId: string, ideaId: string): Promise<Idea | null>;
  listIdeas(userId: string): Promise<Idea[]>;
  /** Sets the stage; with `expected`, only when the stored stage still equals it. False = nothing changed. */
  setStage(userId: string, ideaId: string, stage: Stage, expected?: Stage): Promise<boolean>;
  /** Atomically writes version N (+ patch) and moves idea.currentVersion from N-1 to N. Throws ConflictError if N exists or base moved. */
  appendVersion(userId: string, ideaId: string, v: StoredVersion): Promise<void>;
  getVersion(ideaId: string, version: number): Promise<StoredVersion | null>;
  listVersions(ideaId: string): Promise<VersionSummary[]>;
}

export class InMemoryRepo implements Repo {
  private ideas = new Map<string, Idea>();
  private versions = new Map<string, StoredVersion[]>();
  private intakes = new Map<string, IntakeRecord>();

  async createIdea(idea: Idea, intake?: IntakeRecord) {
    const key = `${idea.userId}/${idea.id}`;
    if (this.ideas.has(key)) throw new ConflictError(`idea ${idea.id} exists`);
    this.ideas.set(key, structuredClone(idea));
    if (intake) this.intakes.set(key, structuredClone(intake));
  }
  async updateIdea(userId: string, ideaId: string, fields: IdeaFields) {
    const i = this.ideas.get(`${userId}/${ideaId}`);
    if (!i) return null;
    if (fields.title !== undefined) i.title = fields.title;
    if (fields.summary !== undefined) i.summary = fields.summary;
    if (fields.scenario !== undefined) i.scenario = { ...i.scenario, ...fields.scenario };
    return structuredClone(i);
  }
  async getIntake(userId: string, ideaId: string) {
    const r = this.intakes.get(`${userId}/${ideaId}`);
    return r ? structuredClone(r) : null;
  }
  async saveIntake(userId: string, ideaId: string, s: IntakeSnapshot) {
    const key = `${userId}/${ideaId}`;
    const i = this.ideas.get(key);
    if (!i) return false;
    for (const [k, v] of [["intakeStatus", s.status], ["brief", s.brief], ["scenario", s.scenario]] as const) {
      if (v === null) delete i[k];
      else (i as unknown as Record<string, unknown>)[k] = structuredClone(v);
    }
    if (s.record) this.intakes.set(key, structuredClone(s.record));
    else this.intakes.delete(key);
    return true;
  }
  async getIdea(userId: string, ideaId: string) {
    const i = this.ideas.get(`${userId}/${ideaId}`);
    return i ? structuredClone(i) : null;
  }
  async listIdeas(userId: string) {
    return [...this.ideas.values()].filter((i) => i.userId === userId).map((i) => structuredClone(i));
  }
  async setStage(userId: string, ideaId: string, stage: Stage, expected?: Stage) {
    const i = this.ideas.get(`${userId}/${ideaId}`);
    if (!i || (expected !== undefined && i.stage !== expected)) return false;
    i.stage = stage;
    return true;
  }
  async appendVersion(userId: string, ideaId: string, v: StoredVersion) {
    const idea = this.ideas.get(`${userId}/${ideaId}`);
    const list = this.versions.get(ideaId) ?? [];
    if (!idea || idea.currentVersion !== v.summary.version - 1 || list.some((x) => x.summary.version === v.summary.version)) {
      throw new ConflictError(`version ${v.summary.version} conflicts`);
    }
    list.push(structuredClone(v));
    this.versions.set(ideaId, list);
    idea.currentVersion = v.summary.version;
  }
  async getVersion(ideaId: string, version: number) {
    const v = this.versions.get(ideaId)?.find((x) => x.summary.version === version);
    return v ? structuredClone(v) : null;
  }
  async listVersions(ideaId: string) {
    return (this.versions.get(ideaId) ?? []).map((v) => v.summary);
  }
}

export type { Report, ReportPatch };
