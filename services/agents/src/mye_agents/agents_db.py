"""The agents process's own SQLite file (`.mye-local/agents.db`): settings, secrets, budget, run usage.

Node owns `mye.db` (reports, runs, events); Python owns this one (ADR-0001: agents own settings and keys).
Small synchronous statements only; WAL so readers never block the writer. Opened once per process.
"""

from __future__ import annotations

import os
import sqlite3
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[4]
DEFAULT_PATH = REPO_ROOT / ".mye-local" / "agents.db"

# Ordered, append-only. Never edit an applied migration; add a new one.
# Each migration is a tuple of single SQL statements, applied in one transaction.
MIGRATIONS: tuple[tuple[str, ...], ...] = (
    # 1: settings sections as JSON documents (providers, tiers, limits, search), per user
    (
    """
    CREATE TABLE settings (
      user_id    TEXT NOT NULL,
      section    TEXT NOT NULL,
      json       TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, section)
    );
    """,
    ),
    # 2: encrypted secrets (AES-256-GCM): nonce || ciphertext+tag; AAD = "<user_id>:<name>"
    (
    """
    CREATE TABLE secrets (
      user_id    TEXT NOT NULL,
      name       TEXT NOT NULL,
      blob       BLOB NOT NULL,
      last4      TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, name)
    );
    """,
    ),
    # 3: daily token counter per user (UTC day)
    (
    """
    CREATE TABLE budget_daily (
      user_id TEXT NOT NULL,
      day     TEXT NOT NULL,
      tokens  INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, day)
    );
    """,
    ),
    # 4: per-run, per-persona usage persisted with the run
    (
    """
    CREATE TABLE run_usage (
      run_id     TEXT NOT NULL,
      persona    TEXT NOT NULL,
      tokens_in  INTEGER NOT NULL,
      tokens_out INTEGER NOT NULL,
      cost_usd   REAL,
      cost_known INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (run_id, persona)
    );
    """,
    ),
)


class AgentsDb:
    """One sqlite3 connection shared by threads (check_same_thread=False) behind a re-entrant lock.

    `execute` runs one statement (autocommit). `transaction()` groups statements atomically:

        with db.transaction() as tx:
            tx("INSERT ...", (...))
            rows = tx("SELECT ...")
    """

    def __init__(self, path: str | os.PathLike[str] | None = None) -> None:
        raw = os.fspath(path) if path is not None else os.environ.get("MYE_AGENTS_DB_PATH", str(DEFAULT_PATH))
        if raw != ":memory:":
            p = Path(raw).resolve()
            p.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            # Tightens an existing directory to owner-only (semgrep flags every chmod).
            os.chmod(p.parent, 0o700)  # nosemgrep
            if not p.exists():
                p.touch(mode=0o600)
            os.chmod(p, 0o600)
            raw = str(p)
        self.path = raw
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(raw, check_same_thread=False, isolation_level=None)
        self._conn.execute("PRAGMA busy_timeout=5000")  # first, so concurrent opens wait instead of failing
        self._conn.execute("PRAGMA journal_mode=WAL")
        # NORMAL: the last commits may be lost on power loss; acceptable for settings and counters.
        self._conn.execute("PRAGMA synchronous=NORMAL")
        self._conn.execute("PRAGMA secure_delete=ON")  # deleted secrets don't linger in free pages
        self._migrate()

    def _migrate(self) -> None:
        with self._lock:
            self._conn.execute("CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY)")
            self._conn.execute("BEGIN IMMEDIATE")  # take the write lock before reading what's applied
            try:
                done = {r[0] for r in self._conn.execute("SELECT id FROM schema_migrations")}
                if done and max(done) > len(MIGRATIONS):
                    raise RuntimeError(
                        f"agents.db schema {max(done)} is newer than this code "
                        f"({len(MIGRATIONS)}); update the app"
                    )
                for i, statements in enumerate(MIGRATIONS, start=1):
                    if i in done:
                        continue
                    for sql in statements:
                        self._conn.execute(sql)
                    self._conn.execute("INSERT INTO schema_migrations (id) VALUES (?)", (i,))
                self._conn.execute("COMMIT")
            except BaseException:
                self._conn.execute("ROLLBACK")
                raise

    def execute(self, sql: str, params: tuple[object, ...] = ()) -> list[tuple[object, ...]]:
        """Run one statement under the lock and return all rows."""
        with self._lock:
            return list(self._conn.execute(sql, params))

    @contextmanager
    def transaction(self) -> Iterator[Callable[..., list[tuple[object, ...]]]]:
        """Atomic group of statements (BEGIN IMMEDIATE ... COMMIT, ROLLBACK on error). Re-entrant
        calls to execute() from the same thread inside the block join the transaction. A nested
        transaction() (e.g. the vault inside a settings write) becomes a savepoint: its failure rolls
        back only its own statements and re-raises, so the outer block decides."""
        with self._lock:
            if self._conn.in_transaction:
                # SQLite savepoints nest by name; ROLLBACK TO / RELEASE act on the innermost one.
                self._conn.execute("SAVEPOINT agents_db_nested")
                try:
                    yield lambda sql, params=(): list(self._conn.execute(sql, params))
                except BaseException:
                    self._conn.execute("ROLLBACK TO agents_db_nested")
                    self._conn.execute("RELEASE agents_db_nested")
                    raise
                self._conn.execute("RELEASE agents_db_nested")
                return
            self._conn.execute("BEGIN IMMEDIATE")
            try:
                yield lambda sql, params=(): list(self._conn.execute(sql, params))
            except BaseException:
                self._conn.execute("ROLLBACK")
                raise
            self._conn.execute("COMMIT")

    def close(self) -> None:
        with self._lock:
            self._conn.close()
