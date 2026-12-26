"""`mye-pipeline`: run the due-diligence pipeline from the terminal (one env key, or --fake for offline)."""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import sys
import time
import uuid
from collections.abc import Callable
from pathlib import Path
from typing import Any

from mye_kit.redact import redact

from .fakes import (
    FakeFetcher,
    FakeGraph,
    FakeProvider,
    FakeSearch,
    OfflineFetcher,
    OfflineSearch,
    fake_engine,
    offline_graph,
    offline_scripts,
)
from .llm.config import ProviderConfig
from .llm.http import aclose_shared
from .router import NO_PROVIDER_HINT, Router

FUNDING = ("bootstrapped", "angel", "vc", "grant")
_W = 12
_DIM, _RESET = "\x1b[2m", "\x1b[0m"


def slugify(text: str) -> str:
    """Lowercase [a-z0-9-], 3-40 chars, plus a 6-hex random suffix."""
    s = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")[:32].strip("-")
    if len(s) < 3:
        s = (s + "-idea").strip("-")
    return f"{s}-{uuid.uuid4().hex[:6]}"


def _default_concurrency() -> int:
    try:
        return max(1, int(os.environ.get("MYE_MAX_CONCURRENCY", "5")))
    except ValueError:
        return 5


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="mye-pipeline", description="Run the due-diligence pipeline on an idea.")
    p.add_argument("idea", metavar="IDEA", help="the idea, in a sentence or two")
    p.add_argument("--market", default="US", metavar="CC", help="country code (default US)")
    p.add_argument("--funding", default="bootstrapped", choices=FUNDING)
    p.add_argument("--idea-id", default=None)
    p.add_argument("--personas", default=None, help="comma-separated persona ids (default all)")
    p.add_argument("--out", default=None, help="write the run bundle (JSON) here")
    p.add_argument("--api", default=None, metavar="URL", help="send patches to services/api")
    p.add_argument("--fake", action="store_true", help="fully offline with scripted models")
    p.add_argument("--concurrency", type=int, default=None)
    p.add_argument("--quiet", action="store_true")
    p.add_argument("--json", action="store_true", help="print every event as one JSON line")
    p.add_argument("--stream-text", action="store_true", help="print model text inline")
    return p


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    a = build_parser().parse_args(argv)
    a.idea_id = a.idea_id or slugify(a.idea)
    a.concurrency = a.concurrency if a.concurrency is not None else _default_concurrency()
    a.market = a.market.upper()
    a.personas = [x.strip() for x in a.personas.split(",") if x.strip()] if a.personas else None
    return a


def _pid(ev: dict[str, Any]) -> str:
    return str(ev.get("agentId", ""))[:_W].ljust(_W)


def format_event(ev: dict[str, Any], elapsed: float, *, stream_text: bool = False) -> str | None:
    t = ev.get("type")
    stamp = f"[+{elapsed:.2f}s]"
    if t == "run.started":
        return f"{stamp} run          ▶ started ({len(ev.get('agents', []))} personas)"
    if t == "agent.started":
        return f"{stamp} {_pid(ev)} ▶ started"
    if t == "tool.call":
        tool, summary = str(ev.get("tool", "")), str(ev.get("summary", ""))
        if summary.startswith(tool):
            summary = summary[len(tool):].strip()
        return f"{stamp} {_pid(ev)} → {tool} {summary[:100]}".rstrip()
    if t == "tool.result":
        mark = "✓" if ev.get("ok") else "✗"
        return f"{stamp} {_pid(ev)} {mark} {ev.get('ms', 0)}ms"
    if t == "agent.done":
        if ev.get("ok", True):
            return f"{stamp} {_pid(ev)} ■ done {ev.get('durationMs', 0) / 1000:.1f}s"
        return f"{stamp} {_pid(ev)} ✗ failed: {redact(str(ev.get('error', 'unknown error')))}"
    if t == "report.patch.proposed":
        patch = ev.get("patch") or {}
        who = str((patch.get("author") or {}).get("id") or ev.get("agentId", ""))[:_W].ljust(_W)
        return f"{stamp} {who} ✎ patch ({len(patch.get('ops', []))} ops)"
    if t == "report.version.created":
        return f"{stamp} report       v{ev.get('version')} created"
    if t == "text.delta":
        return f"{stamp} {_pid(ev)} {ev.get('text', '')}" if stream_text else None
    if t == "run.done":
        failed = ev.get("failed") or []
        extra = f", failed: {','.join(failed)}" if failed else ""
        return f"{stamp} run          ■ done{extra}"
    if t == "run.error":
        return f"{stamp} run          ✗ error [{ev.get('code')}]: {redact(str(ev.get('message', '')))}"
    return None


def format_assessment(a: dict[str, Any]) -> list[str]:
    """Printable lines of an engine Assessment: every number and the verdict come from the engine."""
    deal = ", ".join(f"{d['dimension']} (score {d['score']:g}, {d['confidence']} confidence)"
                     for d in a.get("dealbreakers", [])) or "none"
    lines = [
        f"verdict: {a['verdict']}",
        f"overall: {a['overall']:.1f} (gate {a['gate']:g}, {a['lens']} lens, model {a['model']})",
        f"confidence: {a['confidence']}",
        f"assessed: {a['assessed']} of {a['total']} dimensions",
        f"dealbreakers: {deal}",
        f"missing evidence: {', '.join(a.get('missingEvidence', [])) or 'none'}",
    ]
    reasons = [r["code"] + (f"({r['dimension']})" if r.get("dimension") else "")
               for r in a.get("reasons", [])]
    if reasons:
        lines.append(f"reasons: {', '.join(reasons)}")
    return lines


def build_router(fake: bool) -> Router:
    if fake:
        cfg = ProviderConfig(id="fake", protocol="openai", base_url="http://fake", api_key=None,
                             models={"fast": "fake-model", "standard": "fake-model", "deep": "fake-model"})
        return Router([cfg], routing={"budget": {"dailyTokensPerUser": 0}, "tiers": {}},
                      factory=lambda c: FakeProvider(offline_scripts()))
    return Router.from_env()


def _err(msg: str) -> None:
    print(f"mye-pipeline: {redact(msg)}", file=sys.stderr)


async def _run(a: argparse.Namespace) -> int:
    from mye_kit.engine import EngineClient, LocalTransport, default_engine
    from mye_kit.events import LocalBus

    from .orchestrator import Pipeline, RunRequest, ToolDeps
    from .sinks import BundleSink, HttpApiSink

    quiet = a.quiet or a.json
    router = build_router(a.fake)
    if not router.candidates("standard"):
        _err(NO_PROVIDER_HINT + ". Or pass --fake to run offline.")
        return 2
    if not a.fake and not quiet:
        ids = ", ".join(f"{c.id} ({'key set' if c.api_key else 'no key'})" for c in router._configs)
        print(f"{_DIM}providers: {ids}{_RESET}")

    def note(msg: str) -> None:
        if not quiet:
            print(f"{_DIM}{msg}{_RESET}")

    note("web search is offline in phase 1")
    engine = EngineClient(LocalTransport(fake_engine())) if a.fake else default_engine()
    search, fetcher = (OfflineSearch(), OfflineFetcher()) if a.fake else (FakeSearch(), FakeFetcher())
    tools = ToolDeps(engine=engine, search=search, fetcher=fetcher, graph=FakeGraph(graph=offline_graph()))

    bundle: BundleSink | None = None
    if a.api:
        try:
            sink: Any = HttpApiSink(a.api, token=os.environ.get("MYE_INTERNAL_TOKEN") or None)
        except ValueError as e:
            _err(str(e))
            return 2
    else:
        bundle = sink = BundleSink(out=Path(a.out) if a.out else None)

    run_id = f"run-{uuid.uuid4().hex[:12]}"
    bus = LocalBus()
    t0 = time.monotonic()
    proposed = 0

    def on_event(ev: dict[str, Any]) -> None:
        nonlocal proposed
        if ev.get("type") == "report.patch.proposed":
            proposed += 1
        if a.json:
            print(json.dumps(ev, ensure_ascii=False), flush=True)
        elif not a.quiet:
            line = format_event(ev, time.monotonic() - t0, stream_text=a.stream_text)
            if line:
                print(line, flush=True)

    bus.subscribe(on_event)
    pipe = Pipeline(router=router, publisher=bus, sink=sink, tools=tools, max_concurrency=a.concurrency)
    req = RunRequest(run_id=run_id, idea_id=a.idea_id, user_id="local", raw_idea=a.idea,
                     scenario={"market": a.market, "funding": a.funding}, personas=a.personas)
    try:
        result = await pipe.run(req)
    except RuntimeError as e:
        if "engine_unavailable" not in str(e):
            raise
        _err("the score engine module (mye_engine) is not installed: build it with "
             "`uv sync --all-packages` (needs the Rust toolchain), then run again")
        return 2

    path = bundle.write() if bundle is not None else None
    landed = len(bundle.bundle()["patches"]) if bundle is not None and bundle.view is not None else proposed
    if not a.json:
        ran = len(result.results)
        cost = f"${result.cost_usd:.4f}" if result.cost_known else "unknown"
        lines = [
            "",
            f"personas: {ran - len(result.failed)} ok, {len(result.failed)} failed"
            + (f" ({', '.join(result.failed)})" if result.failed else ""),
            f"final version: v{result.version}",
            f"patches landed: {landed}",
            f"tokens: {result.usage.input_tokens} in / {result.usage.output_tokens} out",
            f"cost: {cost}",
            f"output: {path or (a.api or 'none')}",
        ]
        if bundle is not None and bundle.assessment is not None:
            lines[1:1] = ["assessment:", *(f"  {x}" for x in format_assessment(bundle.assessment))]
        if result.error:
            lines.insert(1, f"error: {redact(result.error)}")
        if result.rejected:
            lines.append(f"rejected patches: {len(result.rejected)}")
            lines.extend(f"  - {r.get('persona')}: {redact(str(r.get('error')))}" for r in result.rejected)
        print("\n".join(lines))
    return 0 if result.ok else 1


async def _main(a: argparse.Namespace) -> int:
    try:
        return await _run(a)
    finally:
        await aclose_shared()


def main(argv: list[str] | None = None, *, runner: Callable[[Any], Any] = asyncio.run) -> int:
    try:
        a = parse_args(argv)
    except SystemExit as e:
        return int(e.code) if isinstance(e.code, int) else 2
    if a.concurrency < 1:
        _err("--concurrency must be >= 1")
        return 2
    if len(a.idea.strip()) < 10:
        _err('describe the idea in at least 10 characters, '
             'e.g. "Surplus restaurant meals for night-shift workers"')
        return 2
    try:
        from .personas import load_all

        known = set(load_all())
        bad = [p for p in (a.personas or []) if p not in known]
        if bad:
            _err(f"unknown persona(s): {', '.join(bad)}")
            return 2
    except Exception as e:  # persona loading problems surface in the run itself
        _err(f"warning: could not validate persona ids ({type(e).__name__})")
    try:
        return int(runner(_main(a)))
    except KeyboardInterrupt:
        _err("interrupted")
        return 130
    except Exception as e:
        _err(f"run failed: {type(e).__name__}: {str(e)[:300]}")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
