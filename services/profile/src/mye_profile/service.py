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
import logging
import os
from collections.abc import Callable
from typing import Any

from .extract import ExtractionError, extract
from .models import ImportRequest, has_amount
from .sensitivity import filter_text
from .store import ProfileStore, clean_source

log = logging.getLogger(__name__)

_METRIC_KEY = {"net_monthly": "netMonthlyPln", "expenses_monthly": "expensesMonthlyPln",
               "startup_budget": "startupBudgetPln", "reserve": "reservePln"}


MAX_PENDING = 200
AGENT_PROPS = ("capabilities", "blocking")  # the only node props agents may see (level is a node field)


class EngineMissing(RuntimeError):
    pass


class TooManyPending(RuntimeError):
    pass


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
    async def import_text(self, req: ImportRequest) -> dict[str, Any]:
        """Filter first (engine, no model), then extract on the fast tier, then store facts as pending."""
        if await asyncio.to_thread(self.store.pending_count) >= MAX_PENDING:
            raise TooManyPending("too many unreviewed facts")
        chars = len(req.text)
        res = await asyncio.to_thread(filter_text, req.text, self.filter_engine())
        dropped = dict(res.dropped)
        log.info("profile import: %d chars, %d sentences kept, dropped %s", chars, len(res.kept), dropped)
        if not res.kept or self._router is None:
            await asyncio.to_thread(self.store.log_import, req.source, chars, len(res.kept), dropped)
            return {"dropped": dropped, "facts": [], "invalid": 0}
        router = self._router()
        try:
            ex = await extract(router, res.kept, clean_source(req.source), user_id=self._user,
                               engine_call=self.filter_engine())
        except ExtractionError:
            await asyncio.to_thread(self.store.log_import, req.source, chars, len(res.kept), dropped)
            raise
        finally:
            forget = getattr(router, "forget", None)  # per-run usage entry must not accumulate per import
            if forget is not None:
                forget("profile-import")
        for c, n in (ex.dropped or {}).items():
            dropped[c] = dropped.get(c, 0) + n
        dropped = dict(sorted(dropped.items()))
        facts = await asyncio.to_thread(self.store.add_extraction, ex.facts, ex.edges, req.source, chars,
                                        len(res.kept), dropped)
        return {"dropped": dropped, "facts": facts, "invalid": ex.invalid}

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
