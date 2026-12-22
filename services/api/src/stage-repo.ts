import type Database from "better-sqlite3";

export type ArtifactKind = "prototype" | "plan";

/** What an artefact was generated from (or last edited against): the versions it was built on. */
export interface ArtifactBasis {
  prototypeVersion?: number;
  reportVersion?: number;
}

export interface StoredArtifact {
  version: number;
  json: Record<string, unknown>;
  createdAt: string;
  basis: ArtifactBasis;
}

/** Versions kept per idea and kind; older ones are never deleted, the cap only refuses growth. */
export const MAX_ARTIFACT_VERSIONS = 200;

/** Stage artefacts (prototype spec, build plan), append-only per (idea, kind). Synchronous like the Q&A store. */
export interface StageRepo {
  latest(ideaId: string, kind: ArtifactKind): StoredArtifact | null;
  /** Stores the next version. `make` receives the version number and returns the JSON to store. Null when the cap is reached. */
  append(ideaId: string, kind: ArtifactKind, createdAt: string, make: (version: number) => Record<string, unknown>, basis?: ArtifactBasis): StoredArtifact | null;
  list(ideaId: string, kind: ArtifactKind): { version: number; createdAt: string }[];
}

export class InMemoryStageRepo implements StageRepo {
  private rows = new Map<string, StoredArtifact[]>();
  latest(ideaId: string, kind: ArtifactKind) {
    const l = this.rows.get(`${ideaId}/${kind}`);
    const x = l?.[l.length - 1];
    return x ? structuredClone(x) : null;
  }
  append(ideaId: string, kind: ArtifactKind, createdAt: string, make: (version: number) => Record<string, unknown>, basis: ArtifactBasis = {}) {
    const key = `${ideaId}/${kind}`;
    const l = this.rows.get(key) ?? [];
    if (l.length >= MAX_ARTIFACT_VERSIONS) return null;
    const version = l.length + 1;
    const a: StoredArtifact = { version, json: structuredClone(make(version)), createdAt, basis: { ...basis } };
    l.push(a);
    this.rows.set(key, l);
    return structuredClone(a);
  }
  list(ideaId: string, kind: ArtifactKind) {
    return (this.rows.get(`${ideaId}/${kind}`) ?? []).map((a) => ({ version: a.version, createdAt: a.createdAt }));
  }
}

interface Row {
  version: number;
  json: string;
  created_at: string;
  prototype_version: number | null;
  report_version: number | null;
}

const basisOf = (r: Row): ArtifactBasis => ({
  ...(r.prototype_version !== null ? { prototypeVersion: r.prototype_version } : {}),
  ...(r.report_version !== null ? { reportVersion: r.report_version } : {}),
});

export class SqliteStageRepo implements StageRepo {
  constructor(private readonly db: Database.Database) {}
  latest(ideaId: string, kind: ArtifactKind) {
    const r = this.db.prepare("SELECT version, json, created_at, prototype_version, report_version FROM stage_artifacts WHERE idea_id = ? AND kind = ? ORDER BY version DESC LIMIT 1").get(ideaId, kind) as Row | undefined;
    return r ? { version: r.version, json: JSON.parse(r.json) as Record<string, unknown>, createdAt: r.created_at, basis: basisOf(r) } : null;
  }
  append(ideaId: string, kind: ArtifactKind, createdAt: string, make: (version: number) => Record<string, unknown>, basis: ArtifactBasis = {}) {
    return this.db.transaction(() => {
      const top = this.db.prepare("SELECT version FROM stage_artifacts WHERE idea_id = ? AND kind = ? ORDER BY version DESC LIMIT 1").get(ideaId, kind) as { version: number } | undefined;
      const version = (top?.version ?? 0) + 1;
      if (version > MAX_ARTIFACT_VERSIONS) return null;
      const json = make(version);
      this.db
        .prepare("INSERT INTO stage_artifacts (idea_id, kind, version, json, created_at, prototype_version, report_version) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(ideaId, kind, version, JSON.stringify(json), createdAt, basis.prototypeVersion ?? null, basis.reportVersion ?? null);
      return { version, json, createdAt, basis: { ...basis } };
    }).immediate();
  }
  list(ideaId: string, kind: ArtifactKind) {
    const rows = this.db.prepare("SELECT version, created_at FROM stage_artifacts WHERE idea_id = ? AND kind = ? ORDER BY version").all(ideaId, kind) as Row[];
    return rows.map((r) => ({ version: r.version, createdAt: r.created_at }));
  }
}
