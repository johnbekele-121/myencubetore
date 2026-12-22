"""Pipeline: fans personas out in waves and lands their patches deterministically. Implemented in WP6a.

Per wave: snapshot the ReportView -> run every persona of the wave concurrently (asyncio, bounded by a
semaphore) against that snapshot -> when all finish, rebase + apply their patches through the sink in
persona-id order -> feed dossiers to later waves via `reads:`.
Failure policy: a failed persona is recorded and the run continues; failure of `intake` or `ic`, or
BudgetExceeded, stops the run with run.error. run.done lists failed persona ids.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from .agent import AgentResult
from .llm.types import Usage

STOP_ON_FAILURE = frozenset({"intake", "ic"})


@dataclass(frozen=True)
class RunRequest:
    run_id: str
    idea_id: str
    user_id: str
    raw_idea: str
    scenario: dict[str, Any]
    personas: list[str] | None = None  # subset (keeps wave order); None = all


@dataclass(frozen=True)
class ToolDeps:
    """External effects for tools; reports come from the per-wave snapshot, not from here."""

    engine: Any  # mye_kit.engine.EngineClient
    search: Any  # tools.registry.Search
    fetcher: Any  # tools.registry.Fetcher
    graph: Any  # tools.registry.GraphReader


@dataclass
class RunResult:
    run_id: str
    ok: bool
    version: int
    failed: list[str] = field(default_factory=list)
    results: dict[str, AgentResult] = field(default_factory=dict)
    usage: Usage = field(default_factory=Usage)
    cost_usd: float = 0.0
    cost_known: bool = True
    error: str | None = None
    error_code: str | None = None  # budget | provider | timeout | validation | internal


class Pipeline:
    def __init__(self, *, router: Any, publisher: Any, sink: Any, tools: ToolDeps, max_concurrency: int = 5,
                 loop_factory: Callable[..., Any] | None = None) -> None:
        raise NotImplementedError

    async def run(self, req: RunRequest) -> RunResult:
        raise NotImplementedError
