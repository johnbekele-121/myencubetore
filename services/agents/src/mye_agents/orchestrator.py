"""Pipeline: fans personas out in waves and lands their patches deterministically. Implemented in WP6a.

Per wave: snapshot the ReportView -> run every persona of the wave concurrently (asyncio, bounded by a
semaphore) against that snapshot -> when all finish, rebase + apply their patches through the sink in
persona-id order -> feed dossiers to later waves via `reads:`.
Failure policy: a failed persona is recorded and the run continues; failure of `intake` or `ic`, or
BudgetExceeded, stops the run with run.error. run.done lists failed persona ids.
"""

from __future__ import annotations

import asyncio
import contextlib
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from .agent import AgentInputs, AgentLoop, AgentResult
from .llm.types import Usage
from .personas import Persona, load_all
from .report_view import ReportView, SnapshotReader
from .router import BudgetExceeded, NoProviderAvailable
from .skeleton import build_skeleton
from .tools.registry import ToolContext

MAX_QUESTIONS = 50  # events.schema.json run.done.questions maxItems
STOP_ON_FAILURE = frozenset({"intake", "ic"})
_PROVIDER_ERRORS = ("ProviderError", "ProviderUnavailable", "ThrottleError", "AuthError")


@dataclass(frozen=True)
class RunRequest:
    run_id: str
    idea_id: str
    user_id: str
    raw_idea: str
    scenario: dict[str, Any]
    personas: list[str] | None = None  # subset (keeps wave order); None = all
    brief: dict[str, Any] | None = None  # the founder's idea brief (camelCase); None = no brief (CLI)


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
    rejected: list[dict[str, Any]] = field(default_factory=list)  # [{persona, error}]


class _Stop(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


WaveStop = _Stop  # public name for callers of run_wave (chat)


class Pipeline:
    def __init__(self, *, router: Any, publisher: Any, sink: Any, tools: ToolDeps, max_concurrency: int = 5,
                 loop_factory: Callable[..., Any] | None = None,
                 personas: dict[str, Persona] | None = None, usage_store: Any = None) -> None:
        self.usage_store = usage_store  # budget.RunUsageStore or None; persists per-persona usage at run end
        self.router = router
        self.publisher = publisher
        self.sink = sink
        self.tools = tools
        self.max_concurrency = max(1, max_concurrency)
        self.loop_factory = loop_factory
        self.personas = personas if personas is not None else load_all()

    def _plan(self, req: RunRequest) -> list[list[str]]:
        ids = list(self.personas) if req.personas is None else list(dict.fromkeys(req.personas))
        unknown = sorted(set(ids) - set(self.personas))
        if unknown:
            raise ValueError(f"unknown persona ids: {unknown}")
        by_wave: dict[int, list[str]] = {}
        for pid in ids:
            by_wave.setdefault(self.personas[pid].spec.wave, []).append(pid)
        return [sorted(by_wave[w]) for w in sorted(by_wave)]

    async def run(self, req: RunRequest) -> RunResult:
        plan = self._plan(req)  # ValueError before anything is published
        skeleton = build_skeleton(req.idea_id, req.raw_idea, req.scenario)  # likewise (e.g. idea too short)
        pub = self.publisher
        pub.publish(req.run_id, "run.started", mode="pipeline", agents=[p for w in plan for p in w])
        result = RunResult(run_id=req.run_id, ok=True, version=0)
        try:
            try:
                await self._execute(req, plan, skeleton, result)
            except _Stop as stop:
                result.ok = False
                result.error, result.error_code = stop.message, stop.code
                pub.publish(req.run_id, "run.error", code=stop.code, message=stop.message)
                self._fill_usage(req.run_id, result)
                return result
            self._fill_usage(req.run_id, result)
            pub.publish(req.run_id, "run.done", tokensIn=result.usage.input_tokens,
                        tokensOut=result.usage.output_tokens, costUsd=result.cost_usd,
                        failed=list(result.failed), costKnown=result.cost_known,
                        **({"questions": questions} if (questions := self._questions(result)) else {}))
            return result
        except BaseException as e:
            message = "cancelled" if isinstance(e, asyncio.CancelledError) else type(e).__name__
            with contextlib.suppress(Exception):  # best-effort while unwinding
                pub.publish(req.run_id, "run.error", code="internal", message=message)
            raise
        finally:
            run_usage = getattr(self.router, "run_usage", None)
            if self.usage_store is not None and run_usage is not None:
                with contextlib.suppress(Exception):  # accounting must not fail the run
                    self.usage_store.record(req.run_id, run_usage(req.run_id))
            forget = getattr(self.router, "forget", None)
            if forget is not None:
                forget(req.run_id)

    @staticmethod
    def _questions(result: RunResult) -> list[dict[str, Any]]:
        """Questions queued by ask_founder, in persona-id order, as ProposedQuestion (cap MAX_QUESTIONS)."""
        out: list[dict[str, Any]] = []
        for pid in sorted(result.results):
            r = result.results[pid]
            if not r.ok:
                continue
            for q in r.questions:
                keys = ("dimension", "dimensionKey", "question", "why", "rubric")
                out.append({"by": pid, **{k: q[k] for k in keys if k in q}})
        return out[:MAX_QUESTIONS]

    def _fill_usage(self, run_id: str, result: RunResult) -> None:
        fn = getattr(self.router, "run_usage", None)
        if fn is not None:
            u = fn(run_id)
            result.usage = Usage(input_tokens=u.tokens_in, output_tokens=u.tokens_out)
            result.cost_usd, result.cost_known = u.cost_usd, u.cost_known
        else:
            result.usage = Usage(
                input_tokens=sum(r.usage.input_tokens for r in result.results.values()),
                output_tokens=sum(r.usage.output_tokens for r in result.results.values()),
            )

    async def run_wave(
        self, req: RunRequest, wave_ids: list[str], snap: dict[str, Any], base: int,
        dossiers: dict[str, str], sem: asyncio.Semaphore | None = None,
    ) -> dict[str, AgentResult]:
        """Run `wave_ids` concurrently (bounded by `sem`) against one frozen report snapshot (isolation) and
        return their results by persona id. Budget / provider stops raise `_Stop`; other unexpected errors
        propagate. Does not apply patches: that is the caller's decision (runs apply them, chat does not)."""
        sem = sem if sem is not None else asyncio.Semaphore(self.max_concurrency)
        make_loop = self.loop_factory or (lambda router, publisher: AgentLoop(router, publisher))

        async def run_one(pid: str, snap: dict[str, Any] = snap, base: int = base) -> AgentResult:
            ctx = ToolContext(
                run_id=req.run_id, idea_id=req.idea_id, user_id=req.user_id, persona_id=pid,
                base_version=base, publisher=self.publisher, engine=self.tools.engine,
                search=self.tools.search, fetcher=self.tools.fetcher,
                reports=SnapshotReader(snap), graph=self.tools.graph,
                owns=tuple(self.personas[pid].spec.owns))
            inputs = AgentInputs(
                run_id=req.run_id, idea_id=req.idea_id, user_id=req.user_id, raw_idea=req.raw_idea,
                scenario=req.scenario, base_version=base, dossiers=dict(dossiers), brief=req.brief)
            async with sem:
                loop = make_loop(self.router, self.publisher)
                return await loop.run(self.personas[pid], inputs, ctx)

        tasks = {pid: asyncio.ensure_future(run_one(pid)) for pid in wave_ids}
        try:
            await asyncio.wait(tasks.values(), return_when=asyncio.FIRST_EXCEPTION)
        finally:
            pending = [t for t in tasks.values() if not t.done()]
            for t in pending:
                t.cancel()
            if pending:
                await asyncio.gather(*pending, return_exceptions=True)
        errors = [t.exception() for t in tasks.values() if not t.cancelled() and t.exception()]
        for exc in errors:
            if isinstance(exc, BudgetExceeded):
                raise _Stop("budget", str(exc)[:200])
        for exc in errors:
            if isinstance(exc, NoProviderAvailable):
                raise _Stop("provider", "no model provider available")
        if errors:
            raise errors[0]  # type: ignore[misc]
        return {pid: tasks[pid].result() for pid in wave_ids}

    async def _execute(
        self, req: RunRequest, plan: list[list[str]], skeleton: dict[str, Any], result: RunResult
    ) -> None:
        sink = self.sink
        ensure_idea = getattr(sink, "ensure_idea", None)
        if ensure_idea is not None:
            await ensure_idea(req.idea_id, req.raw_idea)
        await sink.init_report(skeleton)
        view = ReportView(await sink.read(req.idea_id))
        result.version = view.version
        sem = asyncio.Semaphore(self.max_concurrency)
        dossiers: dict[str, str] = {}

        for wave_no, wave_ids in enumerate(plan, start=1):
            snap = view.snapshot()
            base = view.version
            wave_results = await self.run_wave(req, wave_ids, snap, base, dossiers, sem)
            for pid in wave_ids:
                r = wave_results[pid]
                result.results[pid] = r
                if r.ok:
                    dossiers[pid] = r.dossier
                else:
                    result.failed.append(pid)

            if all(not wave_results[pid].ok for pid in wave_ids):
                provider_like = all(
                    (wave_results[pid].error or "").split(":", 1)[0] in _PROVIDER_ERRORS for pid in wave_ids)
                raise _Stop("provider" if provider_like else "internal",
                            f"all personas in wave {wave_no} failed")

            for pid in wave_ids:
                r = wave_results[pid]
                if not r.ok:
                    continue
                tried = accepted = 0
                for patch in r.patches:
                    rebased = view.rebase(patch)
                    if not rebased.ops:
                        continue  # nothing left after dedup: no apply, no version bump
                    tried += 1
                    applied = await sink.apply(rebased)
                    if applied.ok:
                        accepted += 1
                        view.apply_data_ops(rebased, applied.version)
                    else:
                        result.rejected.append({"persona": pid, "error": applied.error})
                if tried and not accepted and pid not in result.failed:
                    result.failed.append(pid)  # everything it filed was rejected by the API
            view = ReportView(await sink.read(req.idea_id))
            result.version = view.version

            for pid in wave_ids:
                if pid in STOP_ON_FAILURE and not wave_results[pid].ok:
                    err = (wave_results[pid].error or "")[:200]
                    raise _Stop("internal", f"{pid} failed: {err}")

        if not any(r.ok for r in result.results.values()):
            raise _Stop("internal", "no persona succeeded")
