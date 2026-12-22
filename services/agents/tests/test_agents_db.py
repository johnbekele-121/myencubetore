import os
import stat

import pytest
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


def test_transaction_commits_and_rolls_back():
    db = AgentsDb(":memory:")
    with db.transaction() as tx:
        tx("INSERT INTO budget_daily (user_id, day, tokens) VALUES (?, ?, ?)", ("u", "d1", 1))
        tx("INSERT INTO budget_daily (user_id, day, tokens) VALUES (?, ?, ?)", ("u", "d2", 2))
    try:
        with db.transaction() as tx:
            tx("INSERT INTO budget_daily (user_id, day, tokens) VALUES (?, ?, ?)", ("u", "d3", 3))
            raise RuntimeError("boom")
    except RuntimeError:
        pass
    assert [r[0] for r in db.execute("SELECT day FROM budget_daily ORDER BY day")] == ["d1", "d2"]


def test_existing_wide_permissions_are_tightened(tmp_path):
    d = tmp_path / "data"
    d.mkdir(mode=0o755)
    f = d / "agents.db"
    f.touch(mode=0o644)
    os.chmod(d, 0o755)  # noqa: S103  # nosemgrep: python.lang.security.audit.insecure-file-permissions.insecure-file-permissions -- deliberately wide, the db must tighten it
    os.chmod(f, 0o644)
    AgentsDb(f).close()
    assert stat.S_IMODE(os.stat(d).st_mode) == 0o700
    assert stat.S_IMODE(os.stat(f).st_mode) == 0o600


def test_newer_schema_is_refused(tmp_path):
    p = tmp_path / "agents.db"
    db = AgentsDb(p)
    db.execute("INSERT INTO schema_migrations (id) VALUES (?)", (len(MIGRATIONS) + 1,))
    db.close()
    try:
        AgentsDb(p)
        raise AssertionError("newer schema accepted")
    except RuntimeError as e:
        assert "newer" in str(e)


def test_concurrent_threads_share_the_connection():
    import threading

    db = AgentsDb(":memory:")

    def bump(i: int) -> None:
        for _ in range(50):
            db.execute(
                "INSERT INTO budget_daily (user_id, day, tokens) VALUES (?, ?, 1) "
                "ON CONFLICT(user_id, day) DO UPDATE SET tokens = tokens + 1",
                ("u", "d"),
            )

    ts = [threading.Thread(target=bump, args=(i,)) for i in range(4)]
    for t in ts:
        t.start()
    for t in ts:
        t.join()
    assert db.execute("SELECT tokens FROM budget_daily")[0][0] == 200


def test_nested_transaction_is_a_savepoint(tmp_path) -> None:
    db = AgentsDb(tmp_path / "agents.db")
    db.execute("CREATE TABLE t (v TEXT)")
    with db.transaction() as tx:
        tx("INSERT INTO t VALUES ('outer')")
        with db.transaction() as inner:
            inner("INSERT INTO t VALUES ('inner')")
        with pytest.raises(RuntimeError), db.transaction() as inner:
            inner("INSERT INTO t VALUES ('dropped')")
            raise RuntimeError("inner fails")
    assert sorted(r[0] for r in db.execute("SELECT v FROM t")) == ["inner", "outer"]


def test_nested_failure_propagates_and_rolls_back_outer(tmp_path) -> None:
    db = AgentsDb(tmp_path / "agents.db")
    db.execute("CREATE TABLE t (v TEXT)")
    with pytest.raises(RuntimeError), db.transaction() as tx:
        tx("INSERT INTO t VALUES ('outer')")
        with db.transaction() as inner:
            inner("INSERT INTO t VALUES ('inner')")
            raise RuntimeError("boom")
    assert db.execute("SELECT v FROM t") == []


def test_doubly_nested_savepoints(tmp_path) -> None:
    db = AgentsDb(tmp_path / "agents.db")
    db.execute("CREATE TABLE t (v TEXT)")
    with db.transaction() as tx:
        tx("INSERT INTO t VALUES ('a')")
        with db.transaction() as mid:
            mid("INSERT INTO t VALUES ('b')")
            with pytest.raises(RuntimeError), db.transaction() as inner:
                inner("INSERT INTO t VALUES ('c')")
                raise RuntimeError("innermost fails")
            mid("INSERT INTO t VALUES ('d')")
    assert sorted(r[0] for r in db.execute("SELECT v FROM t")) == ["a", "b", "d"]
