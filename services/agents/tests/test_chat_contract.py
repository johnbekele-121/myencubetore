"""Chat contract checks: ChatTurnForward schema, payload limits, anchor registry drift, cancel, chat tools."""

from __future__ import annotations

import re
import time
from pathlib import Path

import pytest
from mye_agents import chat
from mye_agents.chat import ANCHOR_SHAPES, TurnBody, anchor_in_registry
from mye_kit.schemas import def_errors, load_schema
from starlette.testclient import TestClient
from test_chat import AUTH, BASE, BODY, PATCH_STEP, make_app, make_service, run, text_of, turn, wait_terminal

ROOT = Path(__file__).resolve().parents[3]

PAYLOAD = {
    "turnId": "turn-1",
    "request": {"sessionId": "chs-1", "ideaId": "demo-idea", "mode": "agent", "personaIds": ["market"],
                "message": "Is it big enough?"},
    "context": {
        "ideaRaw": "A generic example idea",
        "stage": "dd",
        "report": {
            "version": 2, "overall": 58, "thesis": "A thesis.",
            "scenario": {"market": "US", "funding": "angel"},
            "dimensions": [{"key": "market", "label": "Market size", "score": 61, "owner": "market"}],
            "findings": [{"id": "f-1", "persona": "market", "text": "Finding.", "grounding": "estimate"}],
            "findingCount": 1, "openAssumptions": [{"id": "A1", "text": "Assumption."}],
        },
    },
    "history": [{"role": "user", "content": "earlier"}, {"role": "assistant", "content": "answer"}],
}


def test_turn_body_matches_the_schema_both_ways():
    assert def_errors("chat", "ChatTurnForward", PAYLOAD) == []
    body = TurnBody.model_validate(PAYLOAD)
    assert def_errors("chat", "ChatTurnForward", body.dump()) == []
    assert body.dump()["request"]["message"] == "Is it big enough?"


@pytest.mark.parametrize(
    "mutate",
    [
        lambda p: p.update(surprise=1),
        lambda p: p["request"].pop("sessionId"),
        lambda p: p["request"].update(message="x" * 4001),
        lambda p: p.update(history=[{"role": "user", "content": "x"}] * 13),
        lambda p: p["history"][0].update(content="x" * 2001),
    ],
)
def test_schema_and_model_reject_the_same_bad_payloads(mutate):
    import copy

    p = copy.deepcopy(PAYLOAD)
    mutate(p)
    assert def_errors("chat", "ChatTurnForward", p)
    with pytest.raises(ValueError):
        TurnBody.model_validate(p)


def test_limits_come_from_the_schema():
    defs = load_schema("chat")["$defs"]
    assert chat.MAX_MESSAGE_CHARS == defs["ChatTurnRequest"]["properties"]["message"]["maxLength"] == 4000
    assert defs["ChatTurnForward"]["properties"]["history"]["maxItems"] == chat.MAX_HISTORY
    assert chat.MAX_HISTORY_CHARS == 2000 and chat.MAX_IDEA_RAW == 4000


def _sample(shape: str) -> str:
    """A concrete anchor for a registry shape such as `btn:edit-score-<key>` or `finding:<persona>:<n>`."""
    prefix = shape.split(":", 1)[0]
    s = shape.replace("<CC>", "PL").replace("<f>", "seed").replace("<providerId>", "anthropic")
    s = s.replace("<dimensionKey>", "market").replace("<persona>", "market")
    s = s.replace("<n>", "1").replace("<qid>", "q_0a1b2c3d")
    if prefix == "stage":
        s = "stage:report"
    if prefix == "persona":
        s = "persona:market"
    return re.sub(r"<[^>]+>", "x1", s)


def _registry_shapes() -> list[str]:
    text = (ROOT / "apps/web/src/anchors/registry.ts").read_text()
    out = [p.strip() for m in re.finditer(r'shape: "([^"]+)"', text) for p in m.group(1).split(" | ")]
    assert len(out) >= 15, "registry.ts format changed: update this parser"
    return out


def test_every_web_registry_anchor_shape_is_accepted_by_the_navigator():
    rejected = [(s, _sample(s)) for s in _registry_shapes() if not anchor_in_registry(_sample(s))]
    assert rejected == []


def test_registry_samples_are_valid_ui_action_anchors():
    from mye_kit.schemas import errors

    for shape in _registry_shapes():
        action = {"step": 0, "kind": "click", "anchor": _sample(shape), "label": "x"}
        assert errors("ui-action", action) == [], shape
    assert ANCHOR_SHAPES


def test_anchor_match_is_full_not_prefix_or_trailing_newline():
    assert not anchor_in_registry("kpi:overall\n")
    assert not anchor_in_registry("stage:report\nextra")
    assert not anchor_in_registry("kpi:overall:extra")


# ---------------------------------------------------------------------------------------------- chat tools


async def test_chat_personas_lose_ask_founder_and_get_a_suggest_only_patch_tool():
    svc, provider, bus = make_service({"market": [{"text": "ok"}]})
    await run(svc, turn("agent", personaIds=["market"]))
    tools = {t.name: t.description for t in provider.requests[0].tools}
    assert "propose_patch" in tools and "ask_founder" not in tools
    assert "nothing is applied" in tools["propose_patch"]
    assert bus.events[-1]["type"] == "run.done"


async def test_ask_founder_is_refused_even_if_a_model_calls_it():
    call = {"tool_calls": [{"name": "ask_founder", "input": {"question": "q?"}}]}
    svc, _, bus = make_service({"customer": [call, {"text": "done"}]})
    await run(svc, turn("agent", personaIds=["customer"]))
    result = next(e for e in bus.events if e["type"] == "tool.result")
    assert result["ok"] is False
    assert not bus.events[-1].get("questions")


async def test_multi_suggestions_come_before_agent_done():
    svc, _, bus = make_service({"market": [PATCH_STEP, {"text": "M."}], "customer": [{"text": "C."}]})
    await run(svc, turn("multi", personaIds=["market", "customer"]))
    ev = bus.events
    last_delta = max(i for i, e in enumerate(ev) if e["type"] == "text.delta" and e["agentId"] == "market")
    done = next(i for i, e in enumerate(ev) if e["type"] == "agent.done" and e["agentId"] == "market")
    assert last_delta < done
    assert "Suggested report changes" in text_of(bus, "market")


async def test_duplicate_turn_id_is_rejected():
    svc, _, _ = make_service({"assistant": [{"text": "slow"}]}, latency_s=5.0)
    body = turn("chat")
    assert svc.admit(body) is None
    svc.start(body)
    other = turn("chat", sessionId="chs-other")
    assert svc.admit(other) == (409, {"error": "duplicate", "messages": ["this turn id is already running"]})
    await svc.aclose()


# ---------------------------------------------------------------------------------------------- cancel


def test_cancel_route_stops_a_running_turn_and_publishes_cancelled():
    app, pub, provider = make_app({"market": [{"text": "slow"}]})
    provider.latency_s = 5.0
    with TestClient(app, base_url=BASE) as c:
        assert c.post("/internal/chat/turns", json=BODY, headers=AUTH).status_code == 202
        time.sleep(0.1)
        r = c.post("/internal/chat/turns/turn-http1/cancel", headers=AUTH)
        assert r.status_code == 200 and r.json() == {"turnId": "turn-http1", "cancelled": True}
        end = wait_terminal(pub, "turn-http1")
        assert end[1] == "run.error" and end[2]["code"] == "cancelled"
        again = c.post("/internal/chat/turns/turn-http1/cancel", headers=AUTH)
        assert again.json()["cancelled"] is False
        assert c.post("/internal/chat/turns/turn-http1/cancel").status_code == 401



def test_digest_limits_are_schema_only_for_context():
    import copy

    p = copy.deepcopy(PAYLOAD)
    p["context"]["report"]["findings"] = [p["context"]["report"]["findings"][0]] * 16
    assert def_errors("chat", "ChatTurnForward", p)
