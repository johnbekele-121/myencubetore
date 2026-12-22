from __future__ import annotations

import json
from types import SimpleNamespace
from typing import Any

SENSITIVE = {
    "health": "I take medication for insomnia zqhealth.",
    "body": "My body fat is tracked at the gym zqbody.",
    "faith": "I pray at the church zqfaith.",
    "family": "My mother and my wife live nearby zqfamily.",
    "contact": "Reach me at zqcontact@mail.example for details.",
    "address": "My home address is 12 Zqaddress Street.",
    "government_id": "My passport zqgovid is valid.",
    "political": "I voted for the zqpolitical party.",
    "nationality": "My nationality is zqnation.",
    "age": "I am 41 years old zqage.",
}
GOOD = ("I build FastAPI services on AWS. I led a platform team at a logistics company. "
        "I can give 12 hours a week. I know restaurant supply chains.")


class FakeRouter:
    """Scripted model: returns each reply in turn (last one repeats) and records every request."""

    def __init__(self, *replies: str) -> None:
        self.replies = list(replies) or ["{}"]
        self.requests: list[Any] = []

    async def complete(self, tier, req, *, user_id, run_id, agent_id=""):
        self.requests.append((tier, req))
        text = self.replies.pop(0) if len(self.replies) > 1 else self.replies[0]
        return SimpleNamespace(text=text)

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
