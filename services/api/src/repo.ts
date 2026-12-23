import type { Report, ReportPatch } from "@mye/contracts";
import type { Idea, Stage, StoredVersion, VersionSummary } from "./types.js";

export class ConflictError extends Error {}

export interface Repo {
  createIdea(idea: Idea): Promise<void>;
  /** Sets the given fields; null when the idea does not exist. */
  updateIdea(userId: string, ideaId: string, fields: { title?: string; summary?: string }): Promise<Idea | null>;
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

  async createIdea(idea: Idea) {
    if (this.ideas.has(`${idea.userId}/${idea.id}`)) throw new ConflictError(`idea ${idea.id} exists`);
    this.ideas.set(`${idea.userId}/${idea.id}`, structuredClone(idea));
  }
  async updateIdea(userId: string, ideaId: string, fields: { title?: string; summary?: string }) {
    const i = this.ideas.get(`${userId}/${ideaId}`);
    if (!i) return null;
    if (fields.title !== undefined) i.title = fields.title;
    if (fields.summary !== undefined) i.summary = fields.summary;
    return structuredClone(i);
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
