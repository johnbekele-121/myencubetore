# ruff: noqa: E501
"""ProfileService: the store, the engine and the router behind the routes and the agents' graph reader.

Tier rules (the only place they live):
- profile-tier nodes reach agents verbatim;
- private-tier values reach agents only as numbers returned by an engine op (`finance.plan`);
- style-tier nodes never reach scoring context.
All numbers come from engine ops; nothing here adds, compares or rounds.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import logging
import os
from collections.abc import Callable
from typing import Any

from .extract import ExtractionError, extract
from .models import ImportRequest, has_amount
from .sensitivity import classify, filter_text
from .store import ProfileStore, StaleClaim, clean_source

log = logging.getLogger(__name__)

_METRIC_KEY = {"net_monthly": "netMonthlyPln", "expenses_monthly": "expensesMonthlyPln",
               "startup_budget": "startupBudgetPln", "reserve": "reservePln"}


MAX_PENDING = 200
MAX_ACTIVE_DOCUMENTS = 20
AGENT_PROPS = ("capabilities", "blocking")  # the only node props agents may see (level is a node field)


def safe_source(label: str) -> str:
    """The source label is user text too: fall back to `paste` if it is empty or reads as a sensitive category."""
    cleaned = clean_source(label)
    return "paste" if classify(cleaned.replace("-", " ")) else cleaned


class EngineMissing(RuntimeError):
    pass


class TooManyPending(RuntimeError):
    pass


class TooManyDocuments(RuntimeError):
    def __init__(self, message: str, full: bool = False) -> None:
        super().__init__(message)
        self.full = full  # True: the stored-document cap, not the active queue


_ERRORS = {
    "extraction_failed": "the model returned no usable facts; nothing was stored",
    "no_provider": "no model provider is available for the fast tier",
    "budget_exceeded": "daily token budget reached",
    "too_many_pending": "review or remove pending facts before importing more",
    "internal": "processing failed",
}


def error_for(e: BaseException) -> tuple[str, str]:
    """Stable (code, generic message) for a processing failure. Never includes model output or text."""
    name = type(e).__name__
    if isinstance(e, ExtractionError):
        code = "extraction_failed"
    elif isinstance(e, TooManyPending):
        code = "too_many_pending"
    elif name in ("NoProviderAvailable", "AuthError"):
        code = "no_provider"
    elif name == "BudgetExceeded":
        code = "budget_exceeded"
    else:
        code = "internal"
    return code, _ERRORS[code]


class MergeRefused(ValueError):
    pass


def agent_node(n: dict[str, Any]) -> dict[str, Any]:
    """A profile-tier node as agents see it: label verbatim, props reduced to the whitelist."""
    out = {k: v for k, v in n.items() if k != "props"}
    props = {k: v for k, v in n.get("props", {}).items() if k in AGENT_PROPS}
    if props:
        out["props"] = props
    return out


class ProfileService:
    def __init__(self, *, router: Callable[[], Any] | None = None, engine: Callable[[], Any] | None = None,
                 db_path: str | os.PathLike[str] | None = None, user_id: str = "u",
                 store: ProfileStore | None = None) -> None:
        self._router, self._engine = router, engine
        self._db_path, self._user = db_path, user_id
        self._store = store
        self._task: asyncio.Task[None] | None = None
        self._again = False
        self._inflight: set[asyncio.Future[Any]] = set()

    @property
    def store(self) -> ProfileStore:
        if self._store is None:  # opened on first use so processes that never touch profiles create no file
            self._store = ProfileStore(self._db_path, self._user)
        return self._store

    def engine_call(self, op: str, inp: dict[str, Any]) -> Any:
        if self._engine is None:
            raise EngineMissing("engine unavailable")
        return self._engine().call(op, inp)

    def filter_engine(self) -> Callable[[str, dict[str, Any]], Any] | None:
        return self.engine_call if self._engine is not None else None

    # ---------- import ----------
    async def submit(self, req: ImportRequest) -> tuple[str, dict[str, Any]]:
        """Filter first (engine, no model), save the kept sentences as a document, queue it for the worker.

        Dedupe is keyed on the filtered text only (the source label is ignored). Deleting a document later
        keeps the facts already extracted from it.

        Returns (outcome, document) with outcome created | reused | requeued. Raises TooManyPending and
        TooManyDocuments. Dropped text is counted and discarded here: it is never stored or logged."""
        source = safe_source(req.source)
        res = await asyncio.to_thread(filter_text, req.text, self.filter_engine())
        dropped = dict(sorted(res.dropped.items()))
        text = "\n".join(res.kept)
        log.info("profile import: %d chars, %d sentences kept, dropped %s", len(req.text), len(res.kept), dropped)
        digest = hashlib.sha256(text.encode()).hexdigest()
        if res.kept:
            known = await asyncio.to_thread(self.store.documents_by_hash, digest)
            if not any(d["status"] != "failed" for d in known) and \
                    await asyncio.to_thread(self.store.pending_count) >= MAX_PENDING:
                raise TooManyPending("too many unreviewed facts")
        elif await asyncio.to_thread(self.store.pending_count) >= MAX_PENDING:
            raise TooManyPending("too many unreviewed facts")
        outcome, doc = await asyncio.to_thread(
            lambda: self.store.add_document(source=source, text=text, sha256=digest, kept=len(res.kept),
                                            dropped=dropped, max_active=MAX_ACTIVE_DOCUMENTS, done=not res.kept))
        if doc is None:
            if outcome == "full":
                raise TooManyDocuments("too many stored documents: delete old documents first", full=True)
            raise TooManyDocuments("too many documents are waiting to be processed")
        if outcome == "created" and not res.kept:
            await asyncio.to_thread(self.store.log_import, source, len(text), 0, dropped)
        if doc["status"] == "queued":
            self._kick()
        log.info("profile document %s: %s (%s)", doc["id"], doc["status"], outcome)
        return outcome, doc

    def retry(self, did: str) -> tuple[str, dict[str, Any] | None]:
        outcome, doc = self.store.retry_document(did, MAX_ACTIVE_DOCUMENTS)
        if doc:
            self._kick()
        return outcome, doc

    # ---------- background worker ----------
    def start(self) -> None:
        """Startup: resume documents left queued or processing by a previous run."""
        if self.store.resume_documents():
            self._kick()

    def _kick(self) -> None:
        self._again = True
        if self._task is None or self._task.done():
            self._task = asyncio.get_running_loop().create_task(self._work(), name="profile-documents")
            self._task.add_done_callback(self._worker_done)

    async def drain(self) -> None:
        """Wait until no document is queued or being processed (tests and shutdown paths)."""
        while self._task is not None and not self._task.done():
            await asyncio.wait([self._task])

    async def stop(self) -> None:
        """Cancel the worker; an interrupted document goes back to queued for the next start."""
        t, self._task = self._task, None
        if t is not None and not t.done():
            t.cancel()
            await asyncio.gather(t, return_exceptions=True)
        if self._inflight:  # a store call cut off by the cancel still runs in its thread: let it settle
            await asyncio.gather(*list(self._inflight), return_exceptions=True)
        if self._store is not None:
            self.store.resume_documents()

    async def _io(self, fn: Callable[..., Any], *args: Any) -> Any:
        """Run a store call in a thread; cancelling the caller does not abandon the call (stop() awaits it)."""
        fut = asyncio.ensure_future(asyncio.to_thread(fn, *args))
        self._inflight.add(fut)
        fut.add_done_callback(self._inflight.discard)
        return await asyncio.shield(fut)

    @staticmethod
    def _worker_done(t: asyncio.Task[None]) -> None:
        if not t.cancelled() and t.exception() is not None:
            log.error("profile document worker stopped: %s", type(t.exception()).__name__)

    async def _work(self) -> None:
        while True:
            self._again = False
            try:
                doc = await self._io(self.store.claim_document)
            except Exception as e:
                log.error("profile document claim failed: %s", type(e).__name__)
                return
            if doc is None:
                if self._again:
                    continue
                return
            try:
                await self._process(doc)
            except asyncio.CancelledError:
                try:
                    self.store.requeue_document(doc["id"], doc["attempts"])  # sync: runs while being cancelled
                except Exception as e:
                    log.error("profile document %s: requeue failed (%s)", doc["id"], type(e).__name__)
                log.info("profile document %s: queued (interrupted)", doc["id"])
                raise
            except Exception as e:  # never let one document end the worker or stay 'processing'
                log.error("profile document %s: worker error (%s)", doc["id"], type(e).__name__)
                try:
                    self.store.finish_document(doc["id"], doc["attempts"], error=("internal", _ERRORS["internal"]))
                except Exception:
                    with contextlib.suppress(Exception):
                        self.store.requeue_document(doc["id"], doc["attempts"])

    async def _process(self, doc: dict[str, Any]) -> None:
        did, att, source, kept = doc["id"], doc["attempts"], doc["source"], doc["text"].split("\n")
        dropped = dict(doc["dropped"])
        try:
            if await self._io(self.store.pending_count) >= MAX_PENDING:
                raise TooManyPending("too many unreviewed facts")
            if self._router is None:
                await self._io(self.store.log_import, source, doc["chars"], doc["kept"], dropped)
                await self._io(lambda: self.store.finish_document(did, att, dropped=dropped))
                log.info("profile document %s: done", did)
                return
            router = self._router()
            try:
                ex = await extract(router, kept, clean_source(source), user_id=self._user,
                                   engine_call=self.filter_engine())
            finally:
                forget = getattr(router, "forget", None)  # per-run usage entry must not accumulate per import
                if forget is not None:
                    forget("profile-import")
            for c, n in (ex.dropped or {}).items():
                dropped[c] = dropped.get(c, 0) + n
            dropped = dict(sorted(dropped.items()))
            # facts and the document's `done` state commit together: an interruption cannot duplicate facts
            await self._io(lambda: self.store.add_extraction(
                ex.facts, ex.edges, source, doc["chars"], doc["kept"], dropped, finish=(did, att, ex.invalid)))
            log.info("profile document %s: done", did)
        except asyncio.CancelledError:
            raise
        except StaleClaim:
            log.info("profile document %s: claim no longer current", did)
        except Exception as e:
            code, message = error_for(e)
            if isinstance(e, ExtractionError):
                await self._io(self.store.log_import, source, doc["chars"], doc["kept"], dropped)
            await self._io(lambda: self.store.finish_document(did, att, error=(code, message)))
            log.warning("profile document %s: failed (%s)", did, code)

    # ---------- derived numbers ----------
    def _finance_derived(self, private_nodes: list[dict[str, Any]]) -> dict[str, Any]:
        """Private finance values go into the finance engine; only its derived outputs come back."""
        vals: dict[str, float] = {}
        for n in private_nodes:
            p = n.get("props", {})
            if n["type"] == "Finance" and p.get("metric") in _METRIC_KEY and isinstance(p.get("value"), int | float):
                vals[p["metric"]] = p["value"]
        if "net_monthly" not in vals:
            return {}
        try:
            inp: dict[str, Any] = {"netMonthlyPln": int(vals["net_monthly"]), "startupBudgetPln": 0,
                                   "reservePln": 0, "items": []}
            for metric, key in (("expenses_monthly", "expensesMonthlyPln"), ("startup_budget", "startupBudgetPln"),
                                ("reserve", "reservePln")):
                if metric in vals:
                    inp[key] = int(vals[metric])
        except (OverflowError, ValueError, TypeError):  # NaN or infinity that reached the db: no derived numbers
            return {}
        plan = self.engine_call("finance.plan", inp)
        return {"ventureCashPerMonthPln": plan["toVenturePln"], "expensesConfirmed": plan["expensesConfirmed"]}

    # ---------- agent-facing views ----------
    def agent_graph(self) -> dict[str, Any]:
        """BuilderGraph JSON, profile tier only (what graph_query kind=graph and engine_coverage see)."""
        g = self.store.graph(("profile",))
        return {**g, "nodes": [agent_node(n) for n in g["nodes"]]}

    def agent_context(self, idea_id: str | None = None, market: str = "PL", funding: str = "bootstrapped") -> dict[str, Any]:
        full = self.store.graph()
        profile = [agent_node(n) for n in full["nodes"] if n["tier"] == "profile"]
        pids = {n["id"] for n in profile}
        out: dict[str, Any] = {
            "graphVersion": full["version"],
            "nodes": profile,
            "edges": [e for e in full["edges"] if e["s"] in pids and e["t"] in pids],
            "financeDerived": {},
        }
        try:
            out["financeDerived"] = self._finance_derived([n for n in full["nodes"] if n["tier"] == "private"])
        except (EngineMissing, RuntimeError, KeyError, OverflowError, ValueError, TypeError) as e:  # no engine: agents just get no derived cash
            log.warning("derived finance unavailable: %s", type(e).__name__)
        if idea_id:
            try:
                cov = self.coverage(idea_id, market, funding, finance_derived=out["financeDerived"])
                out["coverage"] = cov["agentContext"]
            except (KeyError, EngineMissing, RuntimeError):
                pass  # no engine: nodes and derived finance still stand
        return out

    def coverage(self, idea_id: str, market: str = "PL", funding: str = "bootstrapped",
                 finance_derived: dict[str, Any] | None = None) -> dict[str, Any]:
        """Founder fit and coverage plan from the graph engine's `graph.coverage` op (unknown ideas get the default requirements)."""
        graph = self.store.graph(("profile", "private"))  # engine applies tier rules to what it returns
        fd = finance_derived if finance_derived is not None else self._finance_derived(
            [n for n in graph["nodes"] if n["tier"] == "private"])
        return self.engine_call("graph.coverage", {
            "graph": graph, "idea": idea_id, "scenario": {"market": market, "funding": funding},
            "financeDerived": fd, "useStyle": False})

    def merge(self, ids: list[str], text: str) -> dict[str, Any] | None:
        facts = [self.store.fact(i) for i in dict.fromkeys(ids)]
        if len(facts) < 2 or any(f is None for f in facts):
            return None
        if len({(f["nodeType"], f["tier"]) for f in facts if f}) != 1:
            raise MergeRefused("facts of different types or tiers cannot be merged")
        first = facts[0] or {}
        if first["tier"] != "private" and has_amount(text):
            raise MergeRefused("amounts belong to private-tier facts")
        if filter_text(text, self.filter_engine()).dropped:
            raise MergeRefused("the merged text contains content that is never stored")
        return self.store.merge(ids, text)

    def reader(self) -> ProfileGraphReader:
        return ProfileGraphReader(self)


class ProfileGraphReader:
    """tools.registry.GraphReader backed by the profile store (single user: the argument is ignored)."""

    def __init__(self, svc: ProfileService) -> None:
        self.svc = svc

    def context(self, user_id: str, idea_id: str | None = None) -> dict[str, Any]:
        return self.svc.agent_context(idea_id)

    def graph(self, user_id: str) -> dict[str, Any]:
        return self.svc.agent_graph()
