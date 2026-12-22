# ruff: noqa: E501
"""profile.db: facts, graph nodes and edges, import log. One user (`user_id`, default "u").

Same conventions as agents_db: owner-only file and directory, WAL, secure_delete, serialized access.
Facts are `pending` until confirmed; confirming materializes the graph node. Removing a fact removes its
node and edges. Raw imported text and dropped sentences are never written here: the import log keeps
sizes and per-category counts only.
"""

from __future__ import annotations

import json
import os
import re
import secrets
import sqlite3
import threading
from collections.abc import Iterable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from .models import MAX_LABEL, ExtractedEdge, ExtractedFact, normalize_fact

REPO_ROOT = Path(__file__).resolve().parents[4]
DEFAULT_PATH = REPO_ROOT / ".mye-local" / "profile.db"
USER = "u"

CONF = {"low": "low", "med": "medium", "high": "high"}
CONF_BACK = {v: k for k, v in CONF.items()}
_PREFIX = {"Skill": "s", "Domain": "d", "Role": "r", "Org": "o", "Education": "e", "Place": "p", "Asset": "a",
           "Finance": "f", "Constraint": "c", "Goal": "g", "Idea": "i", "Preference": "x", "Unknown": "u",
           "Person": "n"}

MIGRATIONS: tuple[tuple[str, ...], ...] = (
    (
        """CREATE TABLE facts (
          id TEXT NOT NULL, user_id TEXT NOT NULL DEFAULT 'u', text TEXT NOT NULL, node_type TEXT NOT NULL,
          tier TEXT NOT NULL, conf TEXT NOT NULL, status TEXT NOT NULL, src TEXT NOT NULL,
          level REAL, props TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL,
          PRIMARY KEY (user_id, id))""",
        """CREATE TABLE nodes (
          id TEXT NOT NULL, user_id TEXT NOT NULL DEFAULT 'u', type TEXT NOT NULL, label TEXT NOT NULL,
          tier TEXT NOT NULL, conf TEXT NOT NULL, status TEXT NOT NULL, src TEXT NOT NULL,
          level REAL, props TEXT NOT NULL DEFAULT '{}', PRIMARY KEY (user_id, id))""",
        """CREATE TABLE edges (
          user_id TEXT NOT NULL DEFAULT 'u', s TEXT NOT NULL, rel TEXT NOT NULL, t TEXT NOT NULL,
          PRIMARY KEY (user_id, s, rel, t))""",
        """CREATE TABLE import_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL DEFAULT 'u', source TEXT NOT NULL,
          at TEXT NOT NULL, chars_in INTEGER NOT NULL, sentences_kept INTEGER NOT NULL,
          dropped TEXT NOT NULL, facts INTEGER NOT NULL)""",
        "CREATE TABLE meta (user_id TEXT NOT NULL DEFAULT 'u', k TEXT NOT NULL, v INTEGER NOT NULL,"
        " PRIMARY KEY (user_id, k))",
    ),
)

_SLUG = re.compile(r"[^a-z0-9]+")
_SRC_BAD = re.compile(r"[^a-z0-9-]+")


def _now() -> str:
    return datetime.now(UTC).isoformat(timespec="seconds")


def slug(text: str, limit: int = 30) -> str:
    return _SLUG.sub("_", text.lower()).strip("_")[:limit].strip("_") or "item"


def clean_source(label: str) -> str:
    return _SRC_BAD.sub("-", label.lower()).strip("-")[:40] or "paste"


def _props(f: ExtractedFact) -> dict[str, Any]:
    p: dict[str, Any] = {}
    if f.value is not None:
        p["value"] = f.value
    if f.metric is not None:
        p["metric"] = f.metric
    if f.blocking is not None:
        p["blocking"] = f.blocking
    if f.capabilities:
        p["capabilities"] = list(f.capabilities)
    return p


class ProfileStore:
    def __init__(self, path: str | os.PathLike[str] | None = None, user_id: str = USER) -> None:
        raw = os.fspath(path) if path is not None else os.environ.get("MYE_PROFILE_DB_PATH", str(DEFAULT_PATH))
        if raw != ":memory:":
            p = Path(raw).resolve()
            created = not p.parent.exists()
            p.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            if created or p.parent.name == ".mye-local":  # never re-permission a directory we do not own
                os.chmod(p.parent, 0o700)  # nosemgrep
            if not p.exists():
                p.touch(mode=0o600)
            os.chmod(p, 0o600)
            raw = str(p)
        self.path = raw
        self.user = user_id
        self._lock = threading.RLock()
        self._c = sqlite3.connect(raw, check_same_thread=False, isolation_level=None)
        self._c.row_factory = sqlite3.Row
        self._c.execute("PRAGMA busy_timeout=5000")
        self._c.execute("PRAGMA journal_mode=WAL")
        self._c.execute("PRAGMA synchronous=NORMAL")
        self._c.execute("PRAGMA secure_delete=ON")
        self._migrate()

    def _migrate(self) -> None:
        with self._lock:
            self._c.execute("CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY)")
            self._c.execute("BEGIN IMMEDIATE")
            try:
                done = {r[0] for r in self._c.execute("SELECT id FROM schema_migrations")}
                for i, stmts in enumerate(MIGRATIONS, start=1):
                    if i in done:
                        continue
                    for sql in stmts:
                        self._c.execute(sql)
                    self._c.execute("INSERT INTO schema_migrations (id) VALUES (?)", (i,))
                self._c.execute("COMMIT")
            except BaseException:
                self._c.execute("ROLLBACK")
                raise

    def _scrub(self) -> None:
        """Fold the WAL into the db and truncate it, so deleted or replaced text does not linger there."""
        with self._lock:
            self._c.execute("PRAGMA wal_checkpoint(TRUNCATE)")

    def close(self) -> None:
        with self._lock:
            self._c.close()

    # ---------- helpers ----------
    def _tx(self, fn):  # type: ignore[no-untyped-def]
        with self._lock:
            self._c.execute("BEGIN IMMEDIATE")
            try:
                out = fn(self._c)
                self._c.execute("COMMIT")
                return out
            except BaseException:
                self._c.execute("ROLLBACK")
                raise

    def _bump(self, c: sqlite3.Connection) -> None:
        c.execute("INSERT INTO meta (user_id, k, v) VALUES (?, 'version', 2) "
                  "ON CONFLICT(user_id, k) DO UPDATE SET v = v + 1", (self.user,))

    def version(self) -> int:
        with self._lock:
            r = self._c.execute("SELECT v FROM meta WHERE user_id=? AND k='version'", (self.user,)).fetchone()
        return int(r[0]) if r else 1

    @staticmethod
    def _fact(r: sqlite3.Row) -> dict[str, Any]:
        d: dict[str, Any] = {"id": r["id"], "text": r["text"], "nodeType": r["node_type"], "tier": r["tier"],
                             "confidence": CONF_BACK[r["conf"]], "status": r["status"], "source": r["src"]}
        if r["level"] is not None:
            d["level"] = r["level"]
        props = json.loads(r["props"])
        if props:
            d["props"] = props
        return d

    # ---------- import ----------
    def add_extraction(self, facts: Iterable[ExtractedFact], edges: Iterable[ExtractedEdge], source: str,
                       chars_in: int, kept: int, dropped: dict[str, int]) -> list[dict[str, Any]]:
        facts = [normalize_fact(f) for f in facts]
        src = f"import:{clean_source(source)}:{datetime.now(UTC).date().isoformat()}"

        def run(c: sqlite3.Connection) -> list[dict[str, Any]]:
            taken = {r[0] for r in c.execute("SELECT id FROM facts WHERE user_id=?", (self.user,))}
            ref_to_id: dict[str, str] = {}
            created: list[str] = []
            for f in facts:
                if f.ref in ref_to_id:
                    continue
                fid = f"{_PREFIX[f.nodeType]}_{secrets.token_hex(4)}"  # opaque: wording never leaks into ids
                while fid in taken:
                    fid = f"{_PREFIX[f.nodeType]}_{secrets.token_hex(4)}"
                taken.add(fid)
                ref_to_id[f.ref] = fid
                created.append(fid)
                c.execute(
                    "INSERT INTO facts (id,user_id,text,node_type,tier,conf,status,src,level,props,created_at)"
                    " VALUES (?,?,?,?,?,?,'pending',?,?,?,?)",
                    (fid, self.user, f.text, f.nodeType, f.tier or "profile", CONF[f.confidence], src,
                     f.level, json.dumps(_props(f)), _now()))
            for e in edges:
                s, t = ref_to_id.get(e.s), ref_to_id.get(e.t)
                if s and t and s != t:
                    c.execute("INSERT OR IGNORE INTO edges (user_id,s,rel,t) VALUES (?,?,?,?)",
                              (self.user, s, e.rel, t))
            c.execute("INSERT INTO import_log (user_id,source,at,chars_in,sentences_kept,dropped,facts)"
                      " VALUES (?,?,?,?,?,?,?)",
                      (self.user, clean_source(source), _now(), chars_in, kept, json.dumps(dropped), len(created)))
            rows = [c.execute("SELECT * FROM facts WHERE user_id=? AND id=?", (self.user, i)).fetchone()
                    for i in created]
            return [self._fact(r) for r in rows]

        return self._tx(run)

    def log_import(self, source: str, chars_in: int, kept: int, dropped: dict[str, int]) -> None:
        def run(c: sqlite3.Connection) -> None:
            c.execute("INSERT INTO import_log (user_id,source,at,chars_in,sentences_kept,dropped,facts)"
                      " VALUES (?,?,?,?,?,?,0)",
                      (self.user, clean_source(source), _now(), chars_in, kept, json.dumps(dropped)))
        self._tx(run)

    def import_log(self, limit: int = 50) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._c.execute("SELECT * FROM import_log WHERE user_id=? ORDER BY id DESC LIMIT ?",
                                   (self.user, limit)).fetchall()
        return [{"source": r["source"], "at": r["at"], "chars": r["chars_in"], "kept": r["sentences_kept"],
                 "dropped": json.loads(r["dropped"]), "facts": r["facts"]} for r in rows]

    # ---------- facts ----------
    def facts(self, status: str | None = None, limit: int = 500) -> list[dict[str, Any]]:
        with self._lock:
            if status:
                rows = self._c.execute(
                    "SELECT * FROM facts WHERE user_id=? AND status=? ORDER BY created_at, id LIMIT ?",
                    (self.user, status, limit),
                ).fetchall()
            else:
                rows = self._c.execute(
                    "SELECT * FROM facts WHERE user_id=? ORDER BY created_at, id LIMIT ?", (self.user, limit)
                ).fetchall()
        return [self._fact(r) for r in rows]

    def pending_count(self) -> int:
        with self._lock:
            return int(self._c.execute("SELECT COUNT(*) FROM facts WHERE user_id=? AND status='pending'",
                                       (self.user,)).fetchone()[0])

    def fact(self, fid: str) -> dict[str, Any] | None:
        with self._lock:
            r = self._c.execute("SELECT * FROM facts WHERE user_id=? AND id=?", (self.user, fid)).fetchone()
        return self._fact(r) if r else None

    def confirm(self, fid: str) -> dict[str, Any] | None:
        def run(c: sqlite3.Connection) -> dict[str, Any] | None:
            r = c.execute("SELECT * FROM facts WHERE user_id=? AND id=?", (self.user, fid)).fetchone()
            if r is None:
                return None
            if r["status"] != "confirmed":
                c.execute("UPDATE facts SET status='confirmed' WHERE user_id=? AND id=?", (self.user, fid))
                self._put_node(c, r, r["text"])
                self._bump(c)
            return self._fact(c.execute("SELECT * FROM facts WHERE user_id=? AND id=?",
                                        (self.user, fid)).fetchone())
        return self._tx(run)

    def _put_node(self, c: sqlite3.Connection, r: sqlite3.Row, text: str) -> None:
        c.execute("INSERT OR REPLACE INTO nodes (id,user_id,type,label,tier,conf,status,src,level,props)"
                  " VALUES (?,?,?,?,?,?,'confirmed',?,?,?)",
                  (r["id"], self.user, r["node_type"], text[:MAX_LABEL], r["tier"], r["conf"], r["src"],
                   r["level"], r["props"]))

    def remove(self, fid: str) -> bool:
        def run(c: sqlite3.Connection) -> bool:
            cur = c.execute("DELETE FROM facts WHERE user_id=? AND id=?", (self.user, fid))
            if cur.rowcount == 0:
                return False
            c.execute("DELETE FROM nodes WHERE user_id=? AND id=?", (self.user, fid))
            c.execute("DELETE FROM edges WHERE user_id=? AND (s=? OR t=?)", (self.user, fid, fid))
            self._bump(c)
            return True
        out = self._tx(run)
        self._scrub()
        return out

    def merge(self, ids: list[str], text: str) -> dict[str, Any] | None:
        """Fold facts into the first id (it keeps its type, tier and edges); the others disappear."""
        def run(c: sqlite3.Connection) -> dict[str, Any] | None:
            uniq = list(dict.fromkeys(ids))
            rows = [c.execute("SELECT * FROM facts WHERE user_id=? AND id=?", (self.user, i)).fetchone()
                    for i in uniq]
            if len(uniq) < 2 or any(r is None for r in rows):
                return None
            if len({(r["node_type"], r["tier"]) for r in rows}) != 1:
                raise ValueError("facts of different types or tiers cannot be merged")
            keep = uniq[0]
            all_confirmed = all(r["status"] == "confirmed" for r in rows)
            status = "confirmed" if all_confirmed else "pending"
            c.execute("UPDATE facts SET text=?, status=? WHERE user_id=? AND id=?", (text, status, self.user, keep))
            for other in uniq[1:]:
                c.execute("UPDATE OR IGNORE edges SET s=? WHERE user_id=? AND s=?", (keep, self.user, other))
                c.execute("UPDATE OR IGNORE edges SET t=? WHERE user_id=? AND t=?", (keep, self.user, other))
                c.execute("DELETE FROM edges WHERE user_id=? AND (s=? OR t=?)", (self.user, other, other))
                c.execute("DELETE FROM facts WHERE user_id=? AND id=?", (self.user, other))
                c.execute("DELETE FROM nodes WHERE user_id=? AND id=?", (self.user, other))
            c.execute("DELETE FROM edges WHERE user_id=? AND s=t", (self.user,))
            c.execute("DELETE FROM nodes WHERE user_id=? AND id=?", (self.user, keep))
            kept_row = c.execute("SELECT * FROM facts WHERE user_id=? AND id=?", (self.user, keep)).fetchone()
            if status == "confirmed":
                self._put_node(c, kept_row, text)
            self._bump(c)
            return self._fact(kept_row)
        out = self._tx(run)
        self._scrub()
        return out

    # ---------- graph ----------
    def graph(self, tiers: tuple[str, ...] = ("profile", "private", "style")) -> dict[str, Any]:
        """Confirmed nodes (filtered to `tiers`) and the edges between them, as BuilderGraph JSON."""
        with self._lock:
            rows = self._c.execute("SELECT * FROM nodes WHERE user_id=? ORDER BY id", (self.user,)).fetchall()
            edge_rows = self._c.execute("SELECT s,rel,t FROM edges WHERE user_id=? ORDER BY s,rel,t",
                                        (self.user,)).fetchall()
        nodes: list[dict[str, Any]] = []
        for r in rows:
            if r["tier"] not in tiers:
                continue
            n: dict[str, Any] = {"id": r["id"], "type": r["type"], "label": r["label"], "tier": r["tier"],
                                 "conf": r["conf"], "status": "confirmed", "src": r["src"]}
            if r["level"] is not None:
                n["level"] = r["level"]
            props = json.loads(r["props"])
            if props:
                n["props"] = props
            nodes.append(n)
        ids = {n["id"] for n in nodes}
        edges = [{"s": e["s"], "rel": e["rel"], "t": e["t"]} for e in edge_rows if e["s"] in ids and e["t"] in ids]
        return {"userId": self.user, "version": self.version(), "nodes": nodes, "edges": edges}
