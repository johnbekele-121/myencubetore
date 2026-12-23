from __future__ import annotations

import json
from types import SimpleNamespace
from typing import Any

SENSITIVE = {
    "health": "Notes about medication zqhealth.",
    "body": "Notes about body fat zqbody.",
    "faith": "Notes about church zqfaith.",
    "family": "Notes about my wife zqfamily.",
    "contact": "Reach me at zqcontact@mail.example for details.",
    "address": "My home address is zqaddress.",
    "government_id": "My passport zqgovid is valid.",
    "political": "Notes on voting zqpolitical.",
    "nationality": "Regarding nationality, note zqnation.",
    "age": "My age is zqage.",
}
GOOD = ("I build FastAPI services on AWS. I led a platform team at a logistics company. "
        "I can give 12 hours a week. I know restaurant supply chains.")


class FakeRouter:
    """Scripted model: returns each reply in turn (last one repeats) and records every request."""

    def __init__(self, *replies: str, stops: list[str] | None = None) -> None:
        self.replies = list(replies) or ["{}"]
        self.stops = list(stops or [])
        self.requests: list[Any] = []

    async def complete(self, tier, req, *, user_id, run_id, agent_id=""):
        self.requests.append((tier, req))
        text = self.replies.pop(0) if len(self.replies) > 1 else self.replies[0]
        stop = self.stops.pop(0) if self.stops else "end_turn"
        return SimpleNamespace(text=text, stop_reason=stop)

    def prompts(self) -> str:
        out = []
        for _, r in self.requests:
            out.append(r.system)
            for m in r.messages:
                out.extend(getattr(b, "text", "") for b in m.content)
        return "\n".join(out)


def extraction(*facts: dict[str, Any], edges: list[dict[str, Any]] | None = None) -> str:
    return json.dumps({"facts": list(facts), "edges": edges or []})


def fact(ref: str, text: str, node_type: str = "Skill", tier: str = "profile", **kw: Any) -> dict[str, Any]:
    return {"ref": ref, "text": text, "nodeType": node_type, "tier": tier, "confidence": "high", **kw}
