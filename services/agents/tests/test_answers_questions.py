"""run.done carries the questions queued by ask_founder."""

from __future__ import annotations

from mye_agents.fakes import offline_scripts
from mye_agents.orchestrator import Pipeline
from mye_kit import schemas
from test_orchestrator import ScriptedProvider, build, req

RUBRIC = ["Names a buyer", "Gives a number", "States a source", "Names a next step"]


def ask(question, dimension="customer", key=None):
    extra = {"dimensionKey": key} if key else {}
    return {"name": "ask_founder", "input": {"question": question, "why": "Needed for diligence",
                                              "dimension": dimension, "rubric": RUBRIC, **extra}}


def file_finding(pid, dim):
    f = {"id": f"f-{pid}-{dim}", "persona": pid, "text": "Synthetic finding.", "dimension": dim,
         "grounding": {"kind": "estimate", "method": "synthetic"}}
    return {"name": "propose_patch", "input": {"reason": "test", "ops": [{"op": "addFinding", "finding": f}]}}


def scripts():
    s = offline_scripts()
    s["compliance"] = [{"tool_calls": [ask("How large is the first segment?", "compliance"),
                                     file_finding("compliance", "regulatory")]},
                       {"text": "done"}]
    s["customer"] = [{"tool_calls": [ask("Who pays first?", key="customer"),
                                     ask("What do they use today?", key="problem"),
                                 file_finding("customer", "customer")]},
                     {"text": "done"}]
    return s


async def test_run_done_carries_questions_in_persona_order():
    pipe, bus, _ = build(ScriptedProvider(scripts()))
    await pipe.run(req(["customer", "compliance"]))
    done = bus.events[-1]
    assert done["type"] == "run.done"
    qs = done["questions"]
    assert [(q["by"], q["question"]) for q in qs] == [
        ("compliance", "How large is the first segment?"),
        ("customer", "Who pays first?"), ("customer", "What do they use today?")]
    assert set(qs[0]) == {"by", "dimension", "dimensionKey", "question", "why", "rubric"}
    assert [q["dimensionKey"] for q in qs] == ["regulatory", "customer", "problem"]
    assert not schemas.errors("events", done)


async def test_run_done_omits_questions_when_none():
    pipe, bus, _ = build()
    await pipe.run(req(["intel"]))
    assert "questions" not in bus.events[-1]


async def test_questions_capped_at_50():
    many = [ask(f"Question number {i}?", key="customer") for i in range(8)]
    s = offline_scripts()
    s["customer"] = [{"tool_calls": many}, {"text": "done"}]
    s["compliance"] = list(s["customer"])
    s["redteam"] = list(s["customer"])
    pipe, _bus, _ = build(ScriptedProvider(s))
    res = await pipe.run(req())
    assert len(Pipeline._questions(res)) <= 50
