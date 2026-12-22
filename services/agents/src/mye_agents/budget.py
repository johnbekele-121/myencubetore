"""Durable daily token budget and per-run usage, both in `agents.db`.

`SqliteBudget` implements the router's `TokenBudget`: a per-user, per-UTC-day counter that survives
restarts. Enforcement is reserve-then-reconcile: before a call the router atomically reserves the call's
maximum output tokens with one conditional UPDATE (it only succeeds while the new total stays at or under
the limit), then adds `actual - reserved` afterwards. Concurrent personas therefore cannot jointly pass the
limit by more than the input-side tokens that a reservation cannot know in advance.
Only counter increments happen here; no cost or score arithmetic.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .agents_db import AgentsDb
    from .router import RunUsage


def _utc_now() -> datetime:
    return datetime.now(UTC)


class SqliteBudget:
    def __init__(
        self, db: AgentsDb, *, clock: Callable[[], datetime] = _utc_now, keep_days: int = 31
    ) -> None:
        self._db = db
        self._clock = clock
        self.prune(keep_days)

    def _day(self) -> str:
        return self._clock().astimezone(UTC).strftime("%Y-%m-%d")

    def prune(self, keep_days: int = 31) -> None:
        cutoff = (self._clock().astimezone(UTC) - timedelta(days=keep_days)).strftime("%Y-%m-%d")
        self._db.execute("DELETE FROM budget_daily WHERE day < ?", (cutoff,))

    def used(self, user_id: str) -> int:
        rows = self._db.execute(
            "SELECT tokens FROM budget_daily WHERE user_id = ? AND day = ?", (user_id, self._day()))
        return int(rows[0][0]) if rows else 0  # type: ignore[call-overload]

    def add(self, user_id: str, tokens: int) -> None:
        """One atomic upsert. A negative delta (reservation reconcile) never takes the counter below 0."""
        self._db.execute(
            "INSERT INTO budget_daily (user_id, day, tokens) VALUES (?, ?, MAX(?, 0)) "
            "ON CONFLICT(user_id, day) DO UPDATE SET tokens = MAX(tokens + ?, 0)",
            (user_id, self._day(), tokens, tokens))

    def reserve(self, user_id: str, tokens: int, limit: int) -> bool:
        """Atomically add `tokens` iff the new total stays <= limit. False = would exceed."""
        day = self._day()
        with self._db.transaction() as tx:
            tx("INSERT OR IGNORE INTO budget_daily (user_id, day, tokens) VALUES (?, ?, 0)", (user_id, day))
            rows = tx(
                "UPDATE budget_daily SET tokens = tokens + ? "
                "WHERE user_id = ? AND day = ? AND tokens + ? <= ? RETURNING tokens",
                (tokens, user_id, day, tokens, limit))
        return bool(rows)


@dataclass(frozen=True)
class StoredUsage:
    tokens_in: int
    tokens_out: int
    cost_usd: float
    cost_known: bool


class RunUsageStore:
    """One `run_usage` row per (run, persona), written in one transaction when the run ends."""

    def __init__(self, db: AgentsDb, *, clock: Callable[[], datetime] = _utc_now) -> None:
        self._db = db
        self._clock = clock

    def record(self, run_id: str, usage: RunUsage) -> None:
        per: dict[str, list] = {}
        for c in usage.calls:
            per.setdefault(c.agent_id, []).append(c)
        if not per:
            return
        now = self._clock().astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        with self._db.transaction() as tx:
            for persona, calls in per.items():
                known = [c.cost_usd for c in calls if c.cost_usd is not None]
                tx("INSERT OR REPLACE INTO run_usage "
                   "(run_id, persona, tokens_in, tokens_out, cost_usd, cost_known, created_at) "
                   "VALUES (?, ?, ?, ?, ?, ?, ?)",
                   (run_id, persona, sum(c.tokens_in for c in calls), sum(c.tokens_out for c in calls),
                    round(sum(known), 6) if known else None, int(len(known) == len(calls)), now))

    def usage_for_run(self, run_id: str) -> StoredUsage | None:
        rows = self._db.execute(
            "SELECT SUM(tokens_in), SUM(tokens_out), SUM(cost_usd), MIN(cost_known), COUNT(*) "
            "FROM run_usage WHERE run_id = ?", (run_id,))
        r = rows[0]
        if not r[4]:
            return None
        return StoredUsage(int(r[0]), int(r[1]), round(float(r[2] or 0.0), 6), bool(r[3]))  # type: ignore[call-overload,arg-type]

    def per_persona(self, run_id: str) -> dict[str, StoredUsage]:
        rows = self._db.execute(
            "SELECT persona, tokens_in, tokens_out, cost_usd, cost_known FROM run_usage WHERE run_id = ?",
            (run_id,))
        return {str(p): StoredUsage(int(i), int(o), float(c) if c is not None else 0.0, bool(k))  # type: ignore[call-overload,arg-type]
                for p, i, o, c, k in rows}
