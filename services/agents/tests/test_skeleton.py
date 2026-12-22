import pytest
from mye_agents.skeleton import build_skeleton
from mye_kit.schemas import validator

SCN = {"market": "DE", "funding": "bootstrapped"}


def test_skeleton_valid_and_shaped():
    r = build_skeleton("idea-one", "A tool that helps teams plan shared work", SCN)
    assert not list(validator("report").iter_errors(r))
    assert len(r["dimensions"]) == 9
    assert r["version"] == 1
    assert {d["score"] for d in r["dimensions"]} == {5.0}
    assert r["gate"] == 6.5
    assert r["findings"] == r["assumptions"] == r["sources"] == []
    assert r["thesis"].startswith("A tool")


def test_short_idea_rejected():
    with pytest.raises(ValueError):
        build_skeleton("idea-one", "tiny", SCN)


def test_dimensions_override(tmp_path, monkeypatch):
    p = tmp_path / "d.yaml"
    p.write_text(
        "priorScore: 4.0\ngate: 7.0\ndimensions:\n  - { key: market, label: M, owner: market, weight: 2.0 }\n"
    )
    monkeypatch.setenv("MYE_DIMENSIONS", str(p))
    r = build_skeleton("idea-one", "A tool that helps teams plan shared work", SCN)
    assert [d["key"] for d in r["dimensions"]] == ["market"]
    assert r["gate"] == 7.0 and r["dimensions"][0]["score"] == 4.0
