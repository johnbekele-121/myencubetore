"""AgentLoop: runs one persona to completion through the router and its allowed tools. Implemented in WP5a.

Turn loop: build ChatRequest (system = persona prompt, tools = persona tools, messages so far)
-> router.stream
-> forward TextDelta to batched `text.delta` events -> run every ToolCallReady of the turn concurrently via
tools.registry.run_tool -> append assistant + tool results -> repeat until stop_reason end_turn/max_tokens or
the persona's maxToolCalls is reached (then one final turn, same tool specs with tool_choice="none",
asking for the summary).
"""

from __future__ import annotations

import asyncio
import dataclasses
import json
import logging
import re
import time
from dataclasses import dataclass, field
from typing import Any

from mye_kit.contracts import ReportPatch
from mye_kit.redact import redact

from .llm.types import (
    ChatRequest,
    ChatResponse,
    Done,
    Message,
    TextBlock,
    TextDelta,
    ToolCall,
    ToolCallReady,
    ToolResult,
    Usage,
)
from .personas import Persona
from .tools.registry import ToolContext, ToolError, run_tool, tool_specs
from .untrusted import clip_wrapped

_SECRET_KEY = re.compile(r"key|token|secret|password", re.I)
_MAX_TOOL_OUTPUT = 20_000
_MAX_SUMMARY = 200
_MAX_ERROR = 300
_MAX_CALLS_PER_TURN = 8
_MAX_TRUNCATION_RECOVERIES = 2
_TRUNCATED_MSG = (
    "output was truncated at the token limit; send a smaller call (e.g. fewer ops per propose_patch)"
)
_BUDGET_MSG = "tool call budget exceeded for this turn"
FILING_RESERVE = 3  # tool calls kept back so a researcher can always file its findings
FILING_TOOLS = ("propose_patch", "cite", "ask_founder")
FREE_FAILURES = 4  # failed fetch_source / web_search calls per persona that do not use budget
_FREE_FAIL_TOOLS = frozenset({"fetch_source", "web_search"})
_FILING_NOTE = (
    "You have {n} tool calls left. Stop researching and file your findings now with "
    "propose_patch (scores for your dimensions included)."
)
NO_FINDINGS = "no findings filed"
_log = logging.getLogger(__name__)
_FINAL_PROMPT = (
    "You have used your tool budget. Do not call any more tools. "
    "Reply with your final summary in 2-4 sentences."
)


@dataclass(frozen=True)
class AgentInputs:
    run_id: str
    idea_id: str
    user_id: str
    raw_idea: str
    scenario: dict[str, Any]  # {"market": "PL", "funding": "bootstrapped"}
    base_version: int
    dossiers: dict[str, str] = field(default_factory=dict)  # persona id -> final summary, for `reads:`
    brief: dict[str, Any] | None = None  # founder's idea brief (camelCase keys); None = none given
    first_message: str | None = None  # replaces the idea/brief/scenario message (re-score runs)


@dataclass
class AgentResult:
    persona_id: str
    ok: bool
    patches: list[ReportPatch] = field(default_factory=list)
    questions: list[dict[str, Any]] = field(default_factory=list)
    dossier: str = ""  # the persona's final text
    usage: Usage = field(default_factory=Usage)
    tool_calls: int = 0
    requested: list[str] = field(default_factory=list)  # every tool the model asked for, also those not run
    duration_ms: int = 0
    error: str | None = None


def _must_file(persona: Persona) -> bool:
    """Personas that own a dimension or write the verdict must leave a proposal; others may only talk."""
    return bool(persona.spec.owns) or persona.spec.output == "verdict"


def _mask(value: Any) -> Any:
    if isinstance(value, dict):
        return {k: ("***" if _SECRET_KEY.search(str(k)) else _mask(v)) for k, v in value.items()}
    if isinstance(value, list):
        return [_mask(v) for v in value]
    return value


def _summary(name: str, args: dict[str, Any]) -> str:
    try:
        compact = json.dumps(_mask(args), ensure_ascii=False, separators=(",", ":"), default=str)
    except (TypeError, ValueError):
        compact = "{}"
    return redact(f"{name} {compact}")[:_MAX_SUMMARY]


def _clip(value: Any, limit: int) -> Any:
    if isinstance(value, str):
        return clip_wrapped(value, limit)
    if isinstance(value, dict):
        return {k: _clip(v, limit) for k, v in value.items()}
    if isinstance(value, list):
        return [_clip(v, limit) for v in value]
    return value


def _render(out: Any) -> str:
    """Tool output as JSON within _MAX_TOOL_OUTPUT. Never cuts the JSON text: oversize strings are clipped
    inside their values (wrapped untrusted web content keeps its markers and gets its note inside)."""
    text = json.dumps(out, ensure_ascii=False, default=str)
    for limit in (6000, 3000, 1500, 700, 300):
        if len(text) <= _MAX_TOOL_OUTPUT:
            return text
        text = json.dumps(_clip(out, limit), ensure_ascii=False, default=str)
    if len(text) <= _MAX_TOOL_OUTPUT:
        return text
    return json.dumps({"error": "tool result too large"})


def _add(a: Usage, b: Usage) -> Usage:
    return Usage(
        a.input_tokens + b.input_tokens,
        a.output_tokens + b.output_tokens,
        a.cache_read_tokens + b.cache_read_tokens,
        a.cache_write_tokens + b.cache_write_tokens,
    )


BRIEF_FIELDS = (
    "problem",
    "customer",
    "payer",
    "solution",
    "revenueModel",
    "stage",
    "traction",
    "differentiation",
    "whyNow",
)
_BRIEF_UNKNOWN = "unknown (the founder does not know yet: do not guess)"


def _brief_section(brief: dict[str, Any]) -> str:
    """The founder's idea brief as untrusted data: one `field: value` line per field in schema order."""
    lines = []
    for name in BRIEF_FIELDS:
        value = brief.get(name)
        if not isinstance(value, str) or not value.strip() or value.strip() == "unknown":
            lines.append(f"{name}: {_BRIEF_UNKNOWN}")
        else:
            flat = " ".join(value.split())
            safe = re.sub(r"</?brief", lambda m: m.group(0).replace("<", "&lt;"), flat, flags=re.I)
            lines.append(f"{name}: {safe}")
    return '## Brief\n<brief untrusted="true">\n' + "\n".join(lines) + "\n</brief>"


def _first_message(persona: Persona, inputs: AgentInputs) -> str:
    if inputs.first_message is not None:
        return inputs.first_message
    parts = [
        '## Idea\n<idea untrusted="true">\n' + inputs.raw_idea.replace("<", "&lt;") + "\n</idea>",
    ]
    if inputs.brief is not None:
        parts.append(_brief_section(inputs.brief))
    parts += [
        "## Scenario\n" + json.dumps(inputs.scenario, ensure_ascii=False, sort_keys=True),
        f"## Report version\n{inputs.base_version}",
    ]
    for pid in persona.spec.reads:
        text = inputs.dossiers.get(pid)
        if text:
            safe = re.sub(r"</dossier", "<\\/dossier", text, flags=re.I)
            parts.append(f'<dossier persona="{pid}" untrusted="true">\n{safe}\n</dossier>')
    return "\n\n".join(parts)


class AgentLoop:
    def __init__(
        self,
        router: Any,
        publisher: Any,
        *,
        text_flush_ms: int = 50,
        text_flush_chars: int = 400,
        deadline_s: float = 600.0,
        tool_descriptions: dict[str, str] | None = None,
        strict_filing: bool = True,
        max_tokens: int | None = None,
        tags: dict[str, str] | None = None,
    ) -> None:
        """router: mye_agents.router.Router; publisher: mye_kit.events.EventPublisher."""
        self.router = router
        self.publisher = publisher
        self.text_flush_ms = text_flush_ms
        self.text_flush_chars = text_flush_chars
        self.deadline_s = deadline_s
        # pipeline runs: keep calls back for filing and fail a persona that files nothing (chat turns opt out)
        self.strict_filing = strict_filing
        self.tool_descriptions = tool_descriptions or {}  # name -> description shown to the model (chat mode)
        self.max_tokens = max_tokens  # output cap per model call; None = the ChatRequest default
        self.tags = dict(tags or {})  # extra request tags (e.g. purpose)

    def _pub(self, run_id: str, type_: str, **payload: Any) -> None:
        """Best-effort publish: a broken event bus never fails a persona."""
        try:
            self.publisher.publish(run_id, type_, **payload)
        except Exception as e:
            _log.warning("event publish failed: %s", type(e).__name__)

    async def run(self, persona: Persona, inputs: AgentInputs, ctx: ToolContext) -> AgentResult:
        """Never raises for persona-level failures (returns ok=False with error).

        Re-raises BudgetExceeded, NoProviderAvailable and cancellation.
        """
        from .router import BudgetExceeded, NoProviderAvailable

        started = time.monotonic()
        agent_id = persona.id
        result = AgentResult(persona_id=persona.id, ok=False)
        self._pub(inputs.run_id, "agent.started", agentId=agent_id)
        reraise: BaseException | None = None
        timer = asyncio.timeout(self.deadline_s)
        try:
            async with timer:
                err = await self._loop(persona, inputs, ctx, result)
            if err:
                result.error = err
            elif self.strict_filing and _must_file(persona) and not ctx.patches:
                result.error = NO_FINDINGS
            else:
                result.ok = True
        except (BudgetExceeded, NoProviderAvailable) as e:
            result.error = f"{type(e).__name__}: {str(e)[:_MAX_ERROR]}"
            reraise = e
        except asyncio.CancelledError as e:
            result.error = "CancelledError"
            reraise = e
        except Exception as e:
            if isinstance(e, TimeoutError) and timer.expired():
                result.error = f"timeout after {self.deadline_s:g}s"
            else:
                result.error = f"{type(e).__name__}: {str(e)[:_MAX_ERROR]}"
        result.patches = ctx.patches
        result.questions = ctx.questions
        result.duration_ms = int((time.monotonic() - started) * 1000)
        payload: dict[str, Any] = {"agentId": agent_id, "durationMs": result.duration_ms, "ok": result.ok}
        if result.error:
            payload["error"] = result.error
        self._pub(inputs.run_id, "agent.done", **payload)
        if reraise is not None:
            raise reraise
        return result

    # ---- internals ----
    def _emit_text(self, inputs: AgentInputs, agent_id: str, buf: list[str]) -> None:
        if buf:
            text = "".join(buf)
            buf.clear()
            self._pub(inputs.run_id, "text.delta", agentId=agent_id, text=text)

    async def _loop(
        self, persona: Persona, inputs: AgentInputs, ctx: ToolContext, result: AgentResult
    ) -> str | None:
        """Returns an error string for a persona-level failure, else None."""
        spec = persona.spec
        agent_id = persona.id
        tools = [
            dataclasses.replace(t, description=self.tool_descriptions.get(t.name, t.description))
            for t in tool_specs(spec)
        ]
        tags = {**self.tags, "persona": persona.id, "run": inputs.run_id}
        limits = {} if self.max_tokens is None else {"max_tokens": self.max_tokens}
        messages: list[Message] = [Message.user(_first_message(persona, inputs))]
        calls_made = 0
        free_used = 0
        noted = False
        recoveries = 0
        final = False
        error: str | None = None
        filing_set = [t for t in FILING_TOOLS if t in spec.tools]
        for _turn in range(spec.max_tool_calls + 3 + _MAX_TRUNCATION_RECOVERIES + FREE_FAILURES):
            remaining = spec.max_tool_calls - calls_made
            filing = (
                self.strict_filing
                and bool(filing_set)
                and not final
                and remaining <= FILING_RESERVE
                and not ctx.patches
            )
            offered = [t for t in tools if t.name in filing_set] if filing else tools
            if filing and not noted:
                noted = True
                note = TextBlock(_FILING_NOTE.format(n=max(remaining, 0)))
                if messages[-1].role == "user":
                    messages[-1].content.append(note)
                else:  # pragma: no cover  (the loop always ends a round with a user message)
                    messages.append(Message("user", [note]))
            req = ChatRequest(
                system=persona.prompt,
                messages=list(messages),
                tools=offered,
                tool_choice="none" if final else "auto",
                tags=tags,
                **limits,
            )
            response = await self._turn(spec.tier, req, inputs, agent_id)
            result.usage = _add(result.usage, response.usage)
            result.dossier = response.text
            messages.append(Message("assistant", list(response.content)))
            result.requested += [c.name for c in response.tool_calls]
            calls = [] if final else response.tool_calls
            if final or not calls:
                break
            if response.stop_reason == "max_tokens":
                recoveries += 1
                if recoveries > _MAX_TRUNCATION_RECOVERIES:
                    error = "truncated at token limit"
                    break
                messages.append(
                    Message("user", [ToolResult(c.id, _TRUNCATED_MSG, is_error=True) for c in calls])
                )
                continue
            allowed = max(0, min(spec.max_tool_calls - calls_made, _MAX_CALLS_PER_TURN))
            run_now, surplus = calls[:allowed], calls[allowed:]
            allowed_tools = filing_set if filing else persona.spec.tools
            executed = await asyncio.gather(
                *(self._call(c, persona, inputs, ctx, allowed_tools) for c in run_now)
            )
            by_id = {r.call_id: r for r in executed}
            by_id.update({c.id: ToolResult(c.id, _BUDGET_MSG, is_error=True) for c in surplus})
            content: list[Any] = [by_id[c.id] for c in calls]
            for c, r in zip(run_now, executed, strict=True):
                if c.name in _FREE_FAIL_TOOLS and r.is_error and free_used < FREE_FAILURES:
                    free_used += 1  # a dead link or empty search must not eat the research budget
                else:
                    calls_made += 1
            result.tool_calls = calls_made
            if calls_made >= spec.max_tool_calls:
                final = True
                content.append(TextBlock(_FINAL_PROMPT))
            messages.append(Message("user", content))
        result.tool_calls = calls_made
        return error

    async def _turn(self, tier: str, req: ChatRequest, inputs: AgentInputs, agent_id: str) -> ChatResponse:
        buf: list[str] = []
        size = 0
        last_flush = time.monotonic()
        response: ChatResponse | None = None
        ready: list[ToolCall] = []
        try:
            async for ev in self.router.stream(
                tier, req, user_id=inputs.user_id, run_id=inputs.run_id, agent_id=agent_id
            ):
                if isinstance(ev, TextDelta):
                    buf.append(ev.text)
                    size += len(ev.text)
                    now = time.monotonic()
                    if size >= self.text_flush_chars or (now - last_flush) * 1000 >= self.text_flush_ms:
                        self._emit_text(inputs, agent_id, buf)
                        size, last_flush = 0, now
                elif isinstance(ev, ToolCallReady):
                    ready.append(ev.call)
                elif isinstance(ev, Done):
                    response = ev.response
        finally:
            self._emit_text(inputs, agent_id, buf)
        if response is None:
            raise RuntimeError("stream ended without Done")
        if not response.tool_calls and ready:
            response.content.extend(ready)
        return response

    async def _call(
        self,
        call: ToolCall,
        persona: Persona,
        inputs: AgentInputs,
        ctx: ToolContext,
        allowed: list[str] | None = None,
    ) -> ToolResult:
        agent_id = persona.id
        self._pub(
            inputs.run_id,
            "tool.call",
            agentId=agent_id,
            callId=call.id,
            tool=call.name,
            summary=_summary(call.name, call.input),
        )
        t0 = time.monotonic()
        try:
            out = await run_tool(
                call.name, ctx, call.input, allowed=persona.spec.tools if allowed is None else allowed
            )
            content = _render(out)
            res = ToolResult(call.id, content)
        except ToolError as e:
            res = ToolResult(call.id, str(e), is_error=True)
        except Exception as e:
            res = ToolResult(call.id, f"internal tool error: {type(e).__name__}", is_error=True)
        self._pub(
            inputs.run_id,
            "tool.result",
            agentId=agent_id,
            callId=call.id,
            ok=not res.is_error,
            ms=int((time.monotonic() - t0) * 1000),
        )
        return res
