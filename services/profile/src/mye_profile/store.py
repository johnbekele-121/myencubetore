# ruff: noqa: E501
"""profile.db: facts, graph nodes and edges, import log. One user (`user_id`, default "u").

Same conventions as agents_db: owner-only file and directory, WAL, secure_delete, serialized access.
Facts are `pending` until confirmed; confirming materializes the graph node. Removing a fact removes its
node and edges. Raw imported text and dropped sentences are never written here: the import log keeps
sizes and per-category counts only.
"""

from __future__ import annotations

import json
import logging
import os
import re
import secrets
import sqlite3
import threading
import time
from collections.abc import Iterable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from . import questions as Q
from .models import MAX_LABEL, ExtractedEdge, ExtractedFact, normalize_fact, tier_for

log = logging.getLogger(__name__)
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
    (  # imported documents: kept (filtered) sentences only, never dropped text
        """CREATE TABLE documents (
          id TEXT NOT NULL, user_id TEXT NOT NULL DEFAULT 'u', source TEXT NOT NULL, sha256 TEXT NOT NULL,
          text TEXT NOT NULL, chars INTEGER NOT NULL, kept INTEGER NOT NULL, dropped TEXT NOT NULL,
          status TEXT NOT NULL, facts INTEGER NOT NULL DEFAULT 0, invalid INTEGER NOT NULL DEFAULT 0,
          attempts INTEGER NOT NULL DEFAULT 0, error_code TEXT, error_message TEXT,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (user_id, id))""",
        "CREATE INDEX documents_user_sha ON documents (user_id, sha256)",
        "CREATE INDEX documents_user_created ON documents (user_id, created_at)",
    ),
    (  # clarification questions; each option holds its stored action (never sent out)
        """CREATE TABLE questions (
          id TEXT NOT NULL, user_id TEXT NOT NULL DEFAULT 'u', document_id TEXT, kind TEXT NOT NULL,
          text TEXT NOT NULL, why TEXT, fact_ids TEXT NOT NULL, options TEXT NOT NULL,
          allow_other INTEGER NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL,
          answer TEXT, answered_at TEXT, outcome TEXT, PRIMARY KEY (user_id, id))""",
        "CREATE INDEX questions_user_status ON questions (user_id, status)",
        "CREATE INDEX questions_user_doc ON questions (user_id, document_id)",
    ),
)

ACTIVE = ("queued", "processing")
MAX_DOCUMENTS = 50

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


def preview(f: ExtractedFact, fid: str) -> dict[str, Any]:
    """A normalised extracted fact in stored-fact shape (id given), before it is inserted."""
    d: dict[str, Any] = {"id": fid, "text": f.text, "nodeType": f.nodeType, "tier": f.tier or tier_for(f.nodeType)}
    if f.level is not None:
        d["level"] = f.level
    p = _props(f)
    if p:
        d["props"] = p
    return d


class StaleClaim(RuntimeError):
    pass


class QuestionOpen(RuntimeError):
    """A pending fact cannot be confirmed while an open question involves it."""

    def __init__(self, ids: list[str]) -> None:
        super().__init__("an open question involves this fact")
        self.ids = ids


class StaleAction(RuntimeError):
    """The facts an action refers to are gone or no longer belong to the question."""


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
        for attempt in range(3):
            with self._lock:
                busy = self._c.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0]
            if not busy:
                return
            if attempt < 2:
                time.sleep(0.05)
        log.warning("profile.db checkpoint stayed busy; deleted text may remain in the WAL until the next checkpoint")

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
                       chars_in: int, kept: int, dropped: dict[str, int], *, finish: tuple[str, int, int] | None = None,
                       ids: dict[str, str] | None = None, questions: list[Q.Draft] | None = None,
                       ) -> list[dict[str, Any]]:
        """Insert facts. With `finish=(doc_id, attempt, invalid)` the document is set done in the same
        transaction; a stale claim raises StaleClaim and nothing is written. `ids` (ref -> fact id, from
        `new_ids`) fixes the ids in advance so `questions` (drafts naming them) commit in the same transaction;
        they replace the document's earlier open questions and are capped so at most MAX_OPEN are open."""
        facts = [normalize_fact(f) for f in facts]
        src = f"import:{clean_source(source)}:{datetime.now(UTC).date().isoformat()}"

        def run(c: sqlite3.Connection) -> list[dict[str, Any]]:
            taken = {r[0] for r in c.execute("SELECT id FROM facts WHERE user_id=?", (self.user,))}
            ref_to_id: dict[str, str] = {}
            created: list[str] = []
            for f in facts:
                if f.ref in ref_to_id:
                    continue
                if ids is not None:
                    fid = ids[f.ref]
                else:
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
            if finish is not None and not self._settle(c, finish[0], finish[1], len(created), finish[2], dropped, None):
                raise StaleClaim("document claim is no longer current")
            if finish is not None and questions is not None:
                self._store_questions(c, finish[0], questions)
            rows = [c.execute("SELECT * FROM facts WHERE user_id=? AND id=?", (self.user, i)).fetchone()
                    for i in created]
            return self._dec(c, [self._fact(r) for r in rows])

        return self._tx(run)

    def new_ids(self, facts: Iterable[ExtractedFact]) -> dict[str, str]:
        """Reserve opaque ids (ref -> id) for normalised facts, for `add_extraction(ids=...)`."""
        with self._lock:
            taken = {r[0] for r in self._c.execute("SELECT id FROM facts WHERE user_id=?", (self.user,))}
        out: dict[str, str] = {}
        for f in facts:
            if f.ref in out:
                continue
            fid = f"{_PREFIX[f.nodeType]}_{secrets.token_hex(4)}"
            while fid in taken:
                fid = f"{_PREFIX[f.nodeType]}_{secrets.token_hex(4)}"
            taken.add(fid)
            out[f.ref] = fid
        return out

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

    # ---------- documents ----------
    @staticmethod
    def _doc(r: sqlite3.Row, text: bool = False) -> dict[str, Any]:
        d: dict[str, Any] = {"id": r["id"], "source": r["source"], "createdAt": r["created_at"],
                             "updatedAt": r["updated_at"], "status": r["status"], "chars": r["chars"],
                             "kept": r["kept"], "dropped": json.loads(r["dropped"]), "facts": r["facts"],
                             "invalid": r["invalid"], "attempts": r["attempts"]}
        if r["error_code"]:
            d["error"] = {"code": r["error_code"], "message": r["error_message"] or ""}
        if text:
            d["text"] = r["text"]
        return d

    def _get_doc(self, c: sqlite3.Connection, did: str) -> sqlite3.Row | None:
        return c.execute("SELECT * FROM documents WHERE user_id=? AND id=?", (self.user, did)).fetchone()

    def add_document(self, *, source: str, text: str, sha256: str, kept: int, dropped: dict[str, int],
                     max_active: int, done: bool = False) -> tuple[str, dict[str, Any] | None]:
        """Save a filtered document. Returns (outcome, document):
        created | reused | requeued | busy (active queue full) | full (MAX_DOCUMENTS stored).

        Dedupe is keyed on the filtered text only (`source` is ignored). `done` stores an empty document
        as finished (nothing to extract); it is never deduplicated."""
        def count(c: sqlite3.Connection, active_only: bool) -> int:
            if active_only:
                q = c.execute("SELECT COUNT(*) FROM documents WHERE user_id=? AND status IN ('queued','processing')",
                              (self.user,))
            else:
                q = c.execute("SELECT COUNT(*) FROM documents WHERE user_id=?", (self.user,))
            return int(q.fetchone()[0])

        def run(c: sqlite3.Connection) -> tuple[str, dict[str, Any] | None]:
            now = _now()
            if not done:
                ex = c.execute("SELECT * FROM documents WHERE user_id=? AND sha256=? ORDER BY created_at DESC",
                               (self.user, sha256)).fetchall()
                live = [r for r in ex if r["status"] != "failed"]
                if live:
                    return "reused", self._doc(live[0])
                if ex:
                    if count(c, True) >= max_active:
                        return "busy", None
                    c.execute("UPDATE documents SET status='queued', error_code=NULL, error_message=NULL,"
                              " updated_at=? WHERE user_id=? AND id=?", (now, self.user, ex[0]["id"]))
                    self._drop_doc_questions(c, ex[0]["id"])
                    return "requeued", self._doc(self._get_doc(c, ex[0]["id"]))
            if count(c, False) >= MAX_DOCUMENTS:
                return "full", None
            if not done and count(c, True) >= max_active:
                return "busy", None
            did = f"d_{secrets.token_hex(4)}"
            while self._get_doc(c, did) is not None:
                did = f"d_{secrets.token_hex(4)}"
            c.execute("INSERT INTO documents (id,user_id,source,sha256,text,chars,kept,dropped,status,created_at,updated_at)"
                      " VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                      (did, self.user, clean_source(source), sha256, text, len(text), kept, json.dumps(dropped),
                       "done" if done else "queued", now, now))
            return "created", self._doc(self._get_doc(c, did))
        return self._tx(run)

    def documents_by_hash(self, sha256: str) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._c.execute("SELECT * FROM documents WHERE user_id=? AND sha256=?",
                                   (self.user, sha256)).fetchall()
        return [self._doc(r) for r in rows]

    def _open_by_doc(self, c: sqlite3.Connection) -> dict[str, int]:
        return {r[0]: int(r[1]) for r in c.execute(
            "SELECT document_id, COUNT(*) FROM questions WHERE user_id=? AND status='open' AND document_id IS NOT NULL"
            " GROUP BY document_id", (self.user,))}

    def documents(self, limit: int = MAX_DOCUMENTS) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._c.execute("SELECT * FROM documents WHERE user_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?",
                                   (self.user, limit)).fetchall()
            counts = self._open_by_doc(self._c)
        return [{**self._doc(r), "questions": counts.get(r["id"], 0)} for r in rows]

    def document(self, did: str, text: bool = False) -> dict[str, Any] | None:
        with self._lock:
            r = self._get_doc(self._c, did)
            n = self._open_by_doc(self._c).get(did, 0) if r else 0
        return {**self._doc(r, text), "questions": n} if r else None

    def retry_document(self, did: str, max_active: int = 20) -> tuple[str, dict[str, Any] | None]:
        """failed -> queued. Returns (outcome, document); outcome: queued | not_retryable | missing | busy."""
        def run(c: sqlite3.Connection) -> tuple[str, dict[str, Any] | None]:
            r = self._get_doc(c, did)
            if r is None:
                return "missing", None
            if r["status"] != "failed":
                return "not_retryable", None
            n = c.execute("SELECT COUNT(*) FROM documents WHERE user_id=? AND status IN ('queued','processing')",
                          (self.user,)).fetchone()[0]
            if n >= max_active:
                return "busy", None
            c.execute("UPDATE documents SET status='queued', error_code=NULL, error_message=NULL, updated_at=?"
                      " WHERE user_id=? AND id=?", (_now(), self.user, did))
            self._drop_doc_questions(c, did)
            return "queued", self._doc(self._get_doc(c, did))
        return self._tx(run)

    def delete_document(self, did: str) -> str:
        """Returns deleted | busy | missing."""
        def run(c: sqlite3.Connection) -> str:
            r = self._get_doc(c, did)
            if r is None:
                return "missing"
            if r["status"] in ACTIVE:
                return "busy"
            c.execute("DELETE FROM documents WHERE user_id=? AND id=?", (self.user, did))
            self._drop_doc_questions(c, did)
            return "deleted"
        out = self._tx(run)
        if out == "deleted":
            self._scrub()
        return out

    def resume_documents(self) -> int:
        """Startup: documents left processing go back to queued. Returns how many are queued."""
        def run(c: sqlite3.Connection) -> int:
            c.execute("UPDATE documents SET status='queued', updated_at=? WHERE user_id=? AND status='processing'",
                      (_now(), self.user))
            return int(c.execute("SELECT COUNT(*) FROM documents WHERE user_id=? AND status='queued'",
                                 (self.user,)).fetchone()[0])
        return self._tx(run)

    def claim_document(self) -> dict[str, Any] | None:
        """Oldest queued document -> processing (attempts+1). Returns it with its text."""
        def run(c: sqlite3.Connection) -> dict[str, Any] | None:
            r = c.execute("SELECT id FROM documents WHERE user_id=? AND status='queued' ORDER BY created_at, rowid LIMIT 1",
                          (self.user,)).fetchone()
            if r is None:
                return None
            c.execute("UPDATE documents SET status='processing', attempts=attempts+1, updated_at=?"
                      " WHERE user_id=? AND id=?", (_now(), self.user, r["id"]))
            return self._doc(self._get_doc(c, r["id"]), True)
        return self._tx(run)

    def requeue_document(self, did: str, attempt: int) -> None:
        """processing -> queued, only for the claim (attempt) that is still current."""
        def run(c: sqlite3.Connection) -> None:
            c.execute("UPDATE documents SET status='queued', updated_at=? WHERE user_id=? AND id=?"
                      " AND status='processing' AND attempts=?", (_now(), self.user, did, attempt))
        self._tx(run)

    def finish_document(self, did: str, attempt: int, *, facts: int = 0, invalid: int = 0,
                        dropped: dict[str, int] | None = None, error: tuple[str, str] | None = None) -> bool:
        """Settle a processing document. False (nothing written) when the claim is no longer current."""
        def run(c: sqlite3.Connection) -> bool:
            return self._settle(c, did, attempt, facts, invalid, dropped, error)
        return self._tx(run)

    def _settle(self, c: sqlite3.Connection, did: str, attempt: int, facts: int, invalid: int,
                dropped: dict[str, int] | None, error: tuple[str, str] | None) -> bool:
        if error:
            cur = c.execute("UPDATE documents SET status='failed', error_code=?, error_message=?, updated_at=? "
                            "WHERE user_id=? AND id=? AND status='processing' AND attempts=?",
                            (error[0], error[1], _now(), self.user, did, attempt))
        else:
            cur = c.execute("UPDATE documents SET status='done', facts=?, invalid=?, dropped=COALESCE(?, dropped),"
                            " error_code=NULL, error_message=NULL, updated_at=? "
                            "WHERE user_id=? AND id=? AND status='processing' AND attempts=?",
                            (facts, invalid, json.dumps(dropped) if dropped is not None else None, _now(),
                             self.user, did, attempt))
        return cur.rowcount == 1

    # ---------- facts ----------
    def facts(self, status: str | None = None, limit: int = 500) -> list[dict[str, Any]]:
        with self._lock:
            if status:
                rows = self._c.execute(
                    "SELECT * FROM facts WHERE user_id=? AND status=? ORDER BY created_at, rowid LIMIT ?",
                    (self.user, status, limit),
                ).fetchall()
            else:
                rows = self._c.execute(
                    "SELECT * FROM facts WHERE user_id=? ORDER BY created_at, rowid LIMIT ?", (self.user, limit)
                ).fetchall()
            return self._dec(self._c, [self._fact(r) for r in rows])

    def recent_facts(self, limit: int) -> list[dict[str, Any]]:
        """The newest `limit` facts (pending and confirmed), oldest first."""
        with self._lock:
            rows = self._c.execute("SELECT * FROM facts WHERE user_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?",
                                   (self.user, limit)).fetchall()
        return [self._fact(r) for r in reversed(rows)]

    def pending_count(self) -> int:
        with self._lock:
            return int(self._c.execute("SELECT COUNT(*) FROM facts WHERE user_id=? AND status='pending'",
                                       (self.user,)).fetchone()[0])

    def fact(self, fid: str) -> dict[str, Any] | None:
        with self._lock:
            r = self._c.execute("SELECT * FROM facts WHERE user_id=? AND id=?", (self.user, fid)).fetchone()
            return self._dec(self._c, [self._fact(r)])[0] if r else None

    def _fact_row(self, c: sqlite3.Connection, fid: str) -> sqlite3.Row | None:
        return c.execute("SELECT * FROM facts WHERE user_id=? AND id=?", (self.user, fid)).fetchone()

    def confirm(self, fid: str) -> dict[str, Any] | None:
        """Raises QuestionOpen for a pending fact that an open question involves."""
        def run(c: sqlite3.Connection) -> dict[str, Any] | None:
            r = self._fact_row(c, fid)
            if r is None:
                return None
            if r["status"] != "confirmed":
                qids = self._open_map(c).get(fid)
                if qids:
                    raise QuestionOpen(qids)
                self._confirm_row(c, r)
                self._bump(c)
            return self._dec(c, [self._fact(self._fact_row(c, fid))])[0]  # type: ignore[arg-type]
        return self._tx(run)

    def _confirm_row(self, c: sqlite3.Connection, r: sqlite3.Row) -> None:
        c.execute("UPDATE facts SET status='confirmed' WHERE user_id=? AND id=?", (self.user, r["id"]))
        self._put_node(c, r, r["text"])

    def _put_node(self, c: sqlite3.Connection, r: sqlite3.Row, text: str) -> None:
        c.execute("INSERT OR REPLACE INTO nodes (id,user_id,type,label,tier,conf,status,src,level,props)"
                  " VALUES (?,?,?,?,?,?,'confirmed',?,?,?)",
                  (r["id"], self.user, r["node_type"], text[:MAX_LABEL], r["tier"], r["conf"], r["src"],
                   r["level"], r["props"]))

    def _delete_facts(self, c: sqlite3.Connection, ids: Iterable[str], skip_q: str | None = None) -> list[str]:
        """Delete facts with their node and edges, and take them out of open questions. Returns the ids that existed."""
        gone: list[str] = []
        for fid in dict.fromkeys(ids):
            if c.execute("DELETE FROM facts WHERE user_id=? AND id=?", (self.user, fid)).rowcount:
                gone.append(fid)
            c.execute("DELETE FROM nodes WHERE user_id=? AND id=?", (self.user, fid))
            c.execute("DELETE FROM edges WHERE user_id=? AND (s=? OR t=?)", (self.user, fid, fid))
        if gone:
            self._prune(c, set(gone), skip_q)
        return gone

    def remove(self, fid: str) -> bool:
        def run(c: sqlite3.Connection) -> bool:
            if not self._delete_facts(c, [fid]):
                return False
            self._bump(c)
            return True
        out = self._tx(run)
        self._scrub()
        return out

    def merge(self, ids: list[str], text: str) -> dict[str, Any] | None:
        """Fold facts into the first id (it keeps its type, tier and edges); the others disappear."""
        def run(c: sqlite3.Connection) -> dict[str, Any] | None:
            kept_row = self._merge_rows(c, ids, text, strict=True)
            return self._dec(c, [self._fact(kept_row)])[0] if kept_row is not None else None
        out = self._tx(run)
        self._scrub()
        return out

    def _merge_rows(self, c: sqlite3.Connection, ids: list[str], text: str, *, strict: bool,
                    skip_q: str | None = None) -> sqlite3.Row | None:
        uniq = list(dict.fromkeys(ids))
        rows = [self._fact_row(c, i) for i in uniq]
        if len(uniq) < 2 or any(r is None for r in rows):
            return None
        if strict and len({(r["node_type"], r["tier"]) for r in rows if r}) != 1:
            raise ValueError("facts of different types or tiers cannot be merged")
        keep = uniq[0]
        status = "confirmed" if all(r["status"] == "confirmed" for r in rows if r) else "pending"
        c.execute("UPDATE facts SET text=?, status=? WHERE user_id=? AND id=?", (text, status, self.user, keep))
        for other in uniq[1:]:
            c.execute("UPDATE OR IGNORE edges SET s=? WHERE user_id=? AND s=?", (keep, self.user, other))
            c.execute("UPDATE OR IGNORE edges SET t=? WHERE user_id=? AND t=?", (keep, self.user, other))
        self._delete_facts(c, uniq[1:], skip_q)
        c.execute("DELETE FROM edges WHERE user_id=? AND s=t", (self.user,))
        c.execute("DELETE FROM nodes WHERE user_id=? AND id=?", (self.user, keep))
        kept_row = self._fact_row(c, keep)
        if status == "confirmed" and kept_row is not None:
            self._put_node(c, kept_row, text)
        self._bump(c)
        return kept_row

    # ---------- clarification questions ----------
    def _open_map(self, c: sqlite3.Connection) -> dict[str, list[str]]:
        m: dict[str, list[str]] = {}
        for r in c.execute("SELECT id, fact_ids FROM questions WHERE user_id=? AND status='open'"
                           " ORDER BY created_at, rowid", (self.user,)):
            for f in json.loads(r["fact_ids"]):
                m.setdefault(f, []).append(r["id"])
        return m

    def _dec(self, c: sqlite3.Connection, facts: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Add `openQuestionIds` (only when non-empty)."""
        m = self._open_map(c)
        for f in facts:
            if f["id"] in m:
                f["openQuestionIds"] = m[f["id"]][:20]
        return facts

    @staticmethod
    def _q_out(r: sqlite3.Row) -> dict[str, Any]:
        d: dict[str, Any] = {
            "id": r["id"], "kind": r["kind"], "text": r["text"], "factIds": json.loads(r["fact_ids"]),
            "options": [{k: v for k, v in o.items() if k in ("value", "label", "description")}
                        for o in json.loads(r["options"])],
            "allowOther": bool(r["allow_other"]), "status": r["status"], "createdAt": r["created_at"]}
        if r["document_id"]:
            d["documentId"] = r["document_id"]
        if r["why"]:
            d["why"] = r["why"]
        if r["answer"]:
            d["answer"] = json.loads(r["answer"])
        if r["answered_at"]:
            d["answeredAt"] = r["answered_at"]
        if r["outcome"]:
            d["outcome"] = r["outcome"]
        return d

    def _q_row(self, c: sqlite3.Connection, qid: str) -> sqlite3.Row | None:
        return c.execute("SELECT * FROM questions WHERE user_id=? AND id=?", (self.user, qid)).fetchone()

    def open_count(self) -> int:
        with self._lock:
            return int(self._c.execute("SELECT COUNT(*) FROM questions WHERE user_id=? AND status='open'",
                                       (self.user,)).fetchone()[0])

    def questions(self, status: str = "open") -> tuple[list[dict[str, Any]], int]:
        """(questions, open count). `open`: all open, oldest first. `all`: the 50 newest, open ones first."""
        with self._lock:
            if status == "open":
                rows = self._c.execute("SELECT * FROM questions WHERE user_id=? AND status='open'"
                                       " ORDER BY created_at, rowid", (self.user,)).fetchall()
            else:
                rows = self._c.execute("SELECT * FROM questions WHERE user_id=? ORDER BY created_at DESC, rowid DESC"
                                       " LIMIT 50", (self.user,)).fetchall()
                rows.sort(key=lambda r: r["status"] != "open")
        return [self._q_out(r) for r in rows], self.open_count()

    def question(self, qid: str) -> dict[str, Any] | None:
        """The question as sent out (no stored actions)."""
        with self._lock:
            r = self._q_row(self._c, qid)
        return self._q_out(r) if r else None

    def question_raw(self, qid: str) -> dict[str, Any] | None:
        """Internal: the question with each option's stored `action`."""
        with self._lock:
            r = self._q_row(self._c, qid)
        return {**self._q_out(r), "options": json.loads(r["options"])} if r else None

    def _drop_doc_questions(self, c: sqlite3.Connection, did: str) -> None:
        c.execute("DELETE FROM questions WHERE user_id=? AND document_id=? AND status='open'", (self.user, did))

    def _store_questions(self, c: sqlite3.Connection, did: str, drafts: list[Q.Draft]) -> None:
        self._drop_doc_questions(c, did)
        room = Q.MAX_OPEN - int(c.execute("SELECT COUNT(*) FROM questions WHERE user_id=? AND status='open'",
                                          (self.user,)).fetchone()[0])
        live = [d for d in drafts if all(self._fact_row(c, i) is not None for i in d.fact_ids)]
        chosen = live[:max(room, 0)]
        if len(chosen) < len(drafts):
            log.info("profile review: %d questions discarded (cap or facts gone)", len(drafts) - len(chosen))
        for d in chosen:
            qid = f"q_{secrets.token_hex(4)}"
            while self._q_row(c, qid) is not None:
                qid = f"q_{secrets.token_hex(4)}"
            c.execute("INSERT INTO questions (id,user_id,document_id,kind,text,why,fact_ids,options,allow_other,status,created_at)"
                      " VALUES (?,?,?,?,?,?,?,?,?,'open',?)",
                      (qid, self.user, did, d.kind, d.text, d.why, json.dumps(d.fact_ids), json.dumps(d.options),
                       int(d.allow_other), _now()))

    @staticmethod
    def _prune_action(a: dict[str, Any], gone: set[str]) -> dict[str, Any] | None:
        t = a["type"]
        if t == "keep":
            left = [i for i in a["keep"] if i not in gone]
            return {**a, "keep": left} if left else None
        if t == "drop":
            left = [i for i in a["ids"] if i not in gone]
            return {**a, "ids": left} if left else None
        if t == "merge":
            left = [i for i in a["ids"] if i not in gone]
            return {**a, "ids": left} if len(left) >= 2 else None
        if t in ("retype", "update"):
            return None if a["factId"] in gone else a
        return a

    def _shrink(self, c: sqlite3.Connection, r: sqlite3.Row, left: list[str], opts: list[dict[str, Any]]) -> None:
        """Store a question's reduced facts and options (descriptions re-derived from the actions); close it when
        it can no longer be answered: no facts, too few facts for a conflict or duplicate, or too few options."""
        if opts:
            facts = {i: self._fact(row) for i in left if (row := self._fact_row(c, i)) is not None}
            texts = Q.texts_of(facts)
            opts = [{**o, "description": Q.describe(o["action"], left, texts)} for o in opts]
        if (not left or (r["kind"] in ("conflict", "duplicate") and len(left) < 2)
                or (len(opts) < 2 and not r["allow_other"])):
            c.execute("UPDATE questions SET status='dismissed', outcome=?, fact_ids=?, options=?"
                      " WHERE user_id=? AND id=?", (Q.AUTO_DISMISSED, json.dumps(left or json.loads(r["fact_ids"])),
                                                     json.dumps(opts), self.user, r["id"]))
        else:
            c.execute("UPDATE questions SET fact_ids=?, options=? WHERE user_id=? AND id=?",
                      (json.dumps(left), json.dumps(opts), self.user, r["id"]))

    def _prune(self, c: sqlite3.Connection, gone: set[str], skip_q: str | None = None) -> None:
        """Facts are gone: take them out of open questions; a question left without enough facts or options closes."""
        for r in c.execute("SELECT * FROM questions WHERE user_id=? AND status='open'", (self.user,)).fetchall():
            fids = json.loads(r["fact_ids"])
            if r["id"] == skip_q or not gone & set(fids):
                continue
            opts = []
            for o in json.loads(r["options"]):
                a = self._prune_action(o["action"], gone)
                if a is not None:
                    opts.append({**o, "action": a})
            self._shrink(c, r, [i for i in fids if i not in gone], opts)

    def reconcile_question(self, qid: str) -> None:
        """Drop what an open question can no longer do (missing facts, options whose action is stale) and close it
        when nothing answerable is left."""
        def run(c: sqlite3.Connection) -> None:
            r = self._q_row(c, qid)
            if r is None or r["status"] != "open":
                return
            fids = json.loads(r["fact_ids"])
            left = [i for i in fids if self._fact_row(c, i) is not None]
            opts = []
            for o in json.loads(r["options"]):
                a = self._prune_action(o["action"], set(fids) - set(left))
                try:
                    if a is not None:
                        self._precheck(c, a, left)
                        opts.append({**o, "action": a})
                except StaleAction:
                    continue
            self._shrink(c, r, left, opts)
        self._tx(run)

    def _refresh(self, c: sqlite3.Connection, fid: str) -> None:
        r = self._fact_row(c, fid)
        if r is not None and r["status"] == "confirmed":
            self._put_node(c, r, r["text"])

    def _set_type(self, c: sqlite3.Connection, fid: str, node_type: str) -> None:
        r = self._fact_row(c, fid)
        if r is None:
            raise StaleAction("fact is gone")
        props = json.loads(r["props"])
        tier = tier_for(node_type)  # type: ignore[arg-type]
        if tier != r["tier"] or tier == "private":  # a type change never moves a fact between tiers
            raise StaleAction("type change would change the tier")
        if node_type != "Constraint":
            props.pop("blocking", None)
        if tier != "profile":
            props.pop("capabilities", None)
        if node_type != "Finance":
            props.pop("value", None)
            props.pop("metric", None)
        c.execute("UPDATE facts SET node_type=?, tier=?, level=?, props=? WHERE user_id=? AND id=?",
                  (node_type, tier, r["level"] if node_type == "Skill" else None, json.dumps(props), self.user, fid))
        # relations that only make sense for the old type go with it (ids stay: they are opaque)
        for s_, rel, t_ in c.execute("SELECT s, rel, t FROM edges WHERE user_id=? AND t=?", (self.user, fid)).fetchall():
            allowed = Q.REL_TARGETS.get(rel)
            if allowed is not None and node_type not in allowed:
                c.execute("DELETE FROM edges WHERE user_id=? AND s=? AND rel=? AND t=?", (self.user, s_, rel, t_))
        self._refresh(c, fid)

    def _set_text_props(self, c: sqlite3.Connection, fid: str, text: str | None, p: dict[str, Any] | None) -> None:
        r = self._fact_row(c, fid)
        if r is None:
            raise StaleAction("fact is gone")
        props = json.loads(r["props"])
        level = r["level"]
        if p and "level" in p and r["node_type"] == "Skill":
            level = p["level"]
        if p and "blocking" in p and r["node_type"] == "Constraint":
            props["blocking"] = p["blocking"]
        c.execute("UPDATE facts SET text=?, level=?, props=? WHERE user_id=? AND id=?",
                  (text if text is not None else r["text"], level, json.dumps(props), self.user, fid))
        self._refresh(c, fid)

    def _precheck(self, c: sqlite3.Connection, a: dict[str, Any], qfacts: list[str]) -> dict[str, sqlite3.Row | None]:
        """Re-validate an action against the facts as they are now (an earlier answer may have changed them).
        Raises StaleAction; writes nothing."""
        refs = Q.action_ids(a)
        rows = {i: self._fact_row(c, i) for i in dict.fromkeys([*refs, *qfacts])}
        if not set(refs) <= set(qfacts) or any(rows[i] is None for i in refs):
            raise StaleAction("facts changed")
        t = a["type"]
        if t == "merge":
            tiers = {rows[i]["tier"] for i in a["ids"]}  # type: ignore[index]
            if len(tiers) != 1 or "private" in tiers or tier_for(a["nodeType"]) not in tiers:
                raise StaleAction("facts of different tiers cannot be merged")
        elif t in ("retype", "update"):
            row = rows[a["factId"]]
            if row["tier"] == "private" or (t == "retype" and tier_for(a["nodeType"]) != row["tier"]):  # type: ignore[index]
                raise StaleAction("tier changed")
        return rows

    def _apply(self, c: sqlite3.Connection, a: dict[str, Any], qfacts: list[str], qid: str
               ) -> tuple[list[str], list[str], str]:
        """Apply one stored action. Returns (changed ids, removed ids, outcome sentence).
        Raises StaleAction (before any write) when its facts are gone or outside the question."""
        rows = self._precheck(c, a, qfacts)
        texts = {i: r["text"] for i, r in rows.items() if r is not None and r["tier"] != "private"}
        t = a["type"]
        changed: list[str] = []
        removed: list[str] = []
        if t == "keep":
            removed = self._delete_facts(c, [i for i in qfacts if i not in a["keep"]], qid)
            changed = list(a["keep"])
        elif t == "drop":
            removed = self._delete_facts(c, a["ids"], qid)
        elif t == "merge":
            if self._merge_rows(c, a["ids"], a["text"], strict=False, skip_q=qid) is None:
                raise StaleAction("facts changed")
            first = a["ids"][0]
            if rows[first]["node_type"] != a["nodeType"]:  # type: ignore[index]
                self._set_type(c, first, a["nodeType"])
            if a.get("props"):
                self._set_text_props(c, first, None, a["props"])
            changed, removed = [first], list(dict.fromkeys(a["ids"][1:]))
        elif t == "retype":
            self._set_type(c, a["factId"], a["nodeType"])
            changed = [a["factId"]]
        elif t == "update":
            self._set_text_props(c, a["factId"], a.get("text"), a.get("props"))
            changed = [a["factId"]]
        if changed or removed:
            self._bump(c)
        return changed, removed, Q.outcome_sentence(a, texts, len(removed))

    def apply_answer(self, qid: str, answer: dict[str, Any], action: dict[str, Any]) -> tuple[str, dict[str, Any] | None]:
        """Apply `action` and resolve the question in one transaction.
        Returns (missing | not_open | stale | ok, {question, facts, removed})."""
        def run(c: sqlite3.Connection) -> tuple[str, dict[str, Any] | None]:
            r = self._q_row(c, qid)
            if r is None:
                return "missing", None
            if r["status"] != "open":
                return "not_open", None
            changed, removed, outcome = self._apply(c, action, json.loads(r["fact_ids"]), qid)
            c.execute("UPDATE questions SET status='resolved', answer=?, answered_at=?, outcome=? WHERE user_id=? AND id=?",
                      (json.dumps(answer), _now(), outcome, self.user, qid))
            facts = [self._fact(f) for i in changed if i not in removed and (f := self._fact_row(c, i)) is not None]
            return "ok", {"question": self._q_out(self._q_row(c, qid)),  # type: ignore[arg-type]
                          "facts": self._dec(c, facts), "removed": removed}
        try:
            out = self._tx(run)
        except StaleAction:
            return "stale", None
        if out[1] and out[1]["removed"]:
            self._scrub()
        return out

    def dismiss_question(self, qid: str) -> tuple[str, dict[str, Any] | None]:
        def run(c: sqlite3.Connection) -> tuple[str, dict[str, Any] | None]:
            r = self._q_row(c, qid)
            if r is None:
                return "missing", None
            if r["status"] != "open":
                return "not_open", None
            c.execute("UPDATE questions SET status='dismissed', outcome=? WHERE user_id=? AND id=?",
                      (Q.DISMISSED, self.user, qid))
            return "ok", {"question": self._q_out(self._q_row(c, qid)), "facts": [], "removed": []}  # type: ignore[arg-type]
        return self._tx(run)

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
