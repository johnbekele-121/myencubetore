import os
import stat

from mye_agents.agents_db import MIGRATIONS, AgentsDb


def test_migrations_apply_once_and_tables_exist(tmp_path):
    p = tmp_path / "agents.db"
    db = AgentsDb(p)
    names = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    assert {"settings", "secrets", "budget_daily", "run_usage", "schema_migrations"} <= names
    db.close()
    db = AgentsDb(p)  # reopen: idempotent
    assert db.execute("SELECT count(*) FROM schema_migrations")[0][0] == len(MIGRATIONS)
    db.close()


def test_file_is_private(tmp_path):
    p = tmp_path / "sub" / "agents.db"
    AgentsDb(p).close()
    assert stat.S_IMODE(os.stat(p).st_mode) == 0o600
    assert stat.S_IMODE(os.stat(p.parent).st_mode) == 0o700


def test_memory_db():
    db = AgentsDb(":memory:")
    db.execute("INSERT INTO budget_daily (user_id, day, tokens) VALUES (?, ?, ?)", ("local", "2026-12-22", 5))
    assert db.execute("SELECT tokens FROM budget_daily")[0][0] == 5
