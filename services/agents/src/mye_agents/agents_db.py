"""The agents process's own SQLite file (`.mye-local/agents.db`): settings, secrets, budget, run usage.

Node owns `mye.db` (reports, runs, events); Python owns this one (ADR-0001: agents own settings and keys).
Small synchronous statements only; WAL so readers never block the writer. Opened once per process.
"""

from __future__ import annotations

import os
import sqlite3
import threading
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[4]
DEFAULT_PATH = REPO_ROOT / ".mye-local" / "agents.db"

# Ordered, append-only. Never edit an applied migration; add a new one.
MIGRATIONS: tuple[str, ...] = (
    # 1: settings sections as JSON documents (providers, tiers, limits, search), per user
    """
    CREATE TABLE settings (
      user_id    TEXT NOT NULL,
      section    TEXT NOT NULL,
      json       TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, section)
    );
    """,
    # 2: encrypted secrets (AES-256-GCM): nonce || ciphertext+tag; AAD = "<user_id>:<name>"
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
    # 3: daily token counter per user (UTC day)
    """
    CREATE TABLE budget_daily (
      user_id TEXT NOT NULL,
      day     TEXT NOT NULL,
      tokens  INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, day)
    );
    """,
    # 4: per-run, per-persona usage persisted with the run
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
)


class AgentsDb:
    """Thread-safe wrapper over one sqlite3 connection (check_same_thread=False + a lock)."""

    def __init__(self, path: str | os.PathLike[str] | None = None) -> None:
        raw = os.fspath(path) if path is not None else os.environ.get("MYE_AGENTS_DB_PATH", str(DEFAULT_PATH))
        self.path = raw
        if raw != ":memory:":
            p = Path(raw).resolve()
            p.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            if not p.exists():
                p.touch(mode=0o600)
            os.chmod(p, 0o600)
        self._lock = threading.Lock()
        self.conn = sqlite3.connect(raw, check_same_thread=False, isolation_level=None)
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.execute("PRAGMA synchronous=NORMAL")
        self.conn.execute("PRAGMA busy_timeout=5000")
        self._migrate()

    def _migrate(self) -> None:
        with self._lock:
            self.conn.execute("CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY)")
            done = {r[0] for r in self.conn.execute("SELECT id FROM schema_migrations")}
            for i, sql in enumerate(MIGRATIONS, start=1):
                if i in done:
                    continue
                self.conn.execute("BEGIN")
                try:
                    self.conn.execute(sql)
                    self.conn.execute("INSERT INTO schema_migrations (id) VALUES (?)", (i,))
                    self.conn.execute("COMMIT")
                except Exception:
                    self.conn.execute("ROLLBACK")
                    raise

    def execute(self, sql: str, params: tuple[object, ...] = ()) -> list[tuple[object, ...]]:
        """Run one statement under the lock and return all rows."""
        with self._lock:
            return list(self.conn.execute(sql, params))

    def close(self) -> None:
        with self._lock:
            self.conn.close()
