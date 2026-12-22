"""AgentLoop: runs one persona to completion through the router and its allowed tools. Implemented in WP5a.

Turn loop: build ChatRequest (system = persona prompt, tools = persona tools, messages so far)
-> router.stream
-> forward TextDelta to batched `text.delta` events -> run every ToolCallReady of the turn concurrently via
tools.registry.run_tool -> append assistant + tool results -> repeat until stop_reason end_turn/max_tokens or
the persona's maxToolCalls is reached (then one final turn with tools=[] asking for the summary).
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from mye_kit.contracts import ReportPatch

from .llm.types import Usage
from .personas import Persona
from .tools.registry import ToolContext


@dataclass(frozen=True)
class AgentInputs:
    run_id: str
    idea_id: str
    user_id: str
    raw_idea: str
    scenario: dict[str, Any]  # {"market": "PL", "funding": "bootstrapped"}
    base_version: int
    dossiers: dict[str, str] = field(default_factory=dict)  # persona id -> final summary, for `reads:`


@dataclass
class AgentResult:
    persona_id: str
    ok: bool
    patches: list[ReportPatch] = field(default_factory=list)
    questions: list[dict[str, Any]] = field(default_factory=list)
    dossier: str = ""  # the persona's final text
    usage: Usage = field(default_factory=Usage)
    tool_calls: int = 0
    duration_ms: int = 0
    error: str | None = None


class AgentLoop:
    def __init__(
        self, router: Any, publisher: Any, *, text_flush_ms: int = 50, text_flush_chars: int = 400
    ) -> None:
        """router: mye_agents.router.Router; publisher: mye_kit.events.EventPublisher."""
        raise NotImplementedError

    async def run(self, persona: Persona, inputs: AgentInputs, ctx: ToolContext) -> AgentResult:
        """Never raises for persona-level failures (returns ok=False with error). Re-raises BudgetExceeded."""
        raise NotImplementedError
