"""Extraction tolerates fences and notes around the JSON and recovers from a cut-off reply."""
from __future__ import annotations

import asyncio

import pytest
from mye_profile.extract import MAX_OUTPUT_TOKENS, ExtractionError, _parse, extract
from profile_helpers import FakeRouter, extraction, fact

OBJ = '{"facts":[],"edges":[]}'


@pytest.mark.parametrize("reply", [
    OBJ,
    f"```json\n{OBJ}\n```",
    f"```json\n{OBJ}\n```\n\nNote: one sentence was not professional, so I skipped it.",
    f"Here is the JSON:\n```json\n{OBJ}\n```",
    f"{OBJ}\nThat is all.",
])
def test_parse_finds_the_object_among_prose_and_fences(reply):
    assert _parse(reply) == {"facts": [], "edges": []}


@pytest.mark.parametrize("reply", ["", "no json here", '```json\n{"facts":[{"ref":"f1"', '{"edges":[]}'])
def test_parse_rejects_missing_cut_off_or_wrong_shape(reply):
    with pytest.raises(ValueError):
        _parse(reply)


def test_extract_asks_for_fewer_facts_after_a_cut_off_reply():
    good = extraction(fact("f1", "Builds web services in Python", capabilities=[]))
    cut = '```json\n{"facts":[{"ref":"f1","text":"Builds'
    router = FakeRouter(cut, good, stops=["max_tokens", "end_turn"])
    out = asyncio.run(extract(router, ["I build web services in Python."], "paste", user_id="u"))
    assert [f.text for f in out.facts] == ["Builds web services in Python"]
    assert router.requests[0][1].max_tokens == MAX_OUTPUT_TOKENS
    assert "cut off" in router.requests[1][1].messages[-1].content[0].text


def test_extract_gives_up_after_two_unusable_replies():
    router = FakeRouter("not json", "still not json")
    with pytest.raises(ExtractionError):
        asyncio.run(extract(router, ["I build web services in Python."], "paste", user_id="u"))
