import copy

import pytest
from mye_agents.report_view import ReportView
from mye_agents.skeleton import build_skeleton
from mye_kit.contracts import ReportPatch

SCN = {"market": "DE", "funding": "bootstrapped"}


def src(i, url, title="T"):
    return {"id": i, "title": title, "publisher": "Pub", "kind": "docs", "url": url}


def finding(fid, grounding=None, text="Some finding"):
    return {
        "id": fid, "persona": "market", "text": text, "dimension": "market",
        "grounding": grounding or {"kind": "estimate", "method": "rough sizing"},
    }


def patch(ops, base=1):
    return ReportPatch.model_validate(
        {"ideaId": "idea-one", "baseVersion": base, "author": {"kind": "persona", "id": "market"},
         "reason": "because", "ops": ops}
    )


def base_report():
    r = build_skeleton("idea-one", "A tool that helps teams plan shared work", SCN)
    r["sources"] = [src(1, "https://a.example/x"), src(4, "https://b.example/y")]
    return r


def test_snapshot_isolation():
    v = ReportView(base_report())
    s = v.snapshot()
    s["thesis"] = "changed"
    s["sources"].clear()
    assert v.snapshot()["thesis"] != "changed" and len(v.snapshot()["sources"]) == 2
    orig = base_report()
    v2 = ReportView(orig)
    orig["sources"].clear()
    assert len(v2.snapshot()["sources"]) == 2


def test_rebase_dedup_ids_remap_no_mutation():
    v = ReportView(base_report())
    v.apply_data_ops(patch([{"op": "setThesis", "thesis": "A new thesis statement"}]), 3)
    p = patch(
        [
            {"op": "addSource", "source": src(1, "https://a.example/x/#frag")},  # dup of existing id 1 (-> 1)
            {"op": "addSource", "source": src(1, " https://c.example/z ")},  # new; clashes with id 1
            {"op": "addSource", "source": src(2, "https://c.example/z/")},  # dup within patch
            {"op": "addSource", "source": src(3, "https://d.example/w")},  # new
            {"op": "addFinding", "finding": finding("F1", {"kind": "cited", "sourceIds": [2, 3, 9]})},
        ],
        base=1,
    )
    before = copy.deepcopy(p.dump())
    out = v.rebase(p)
    assert p.dump() == before
    assert out is not p and out.base_version == 3
    srcs = [o.source for o in out.ops if o.op == "addSource"]
    assert [(s.id, s.url.strip()) for s in srcs] == [(5, "https://c.example/z"), (6, "https://d.example/w")]
    f = next(o for o in out.ops if o.op == "addFinding").finding
    assert f.grounding.source_ids == [5, 6, 9]
    assert [o.op for o in out.ops] == ["addSource", "addSource", "addFinding"]
    assert v.rebase(p).dump() == out.dump()  # deterministic


def test_rebase_maps_existing_id():
    v = ReportView(base_report())
    p = patch([
        {"op": "addSource", "source": src(7, "https://b.example/y/")},
        {"op": "addFinding", "finding": finding("F1", {"kind": "cited", "sourceIds": [7]})},
    ])
    out = v.rebase(p)
    assert [o.op for o in out.ops] == ["addFinding"]
    assert out.ops[0].finding.grounding.source_ids == [4]


def test_apply_data_ops_duplicate_finding_raises_without_mutation():
    r = base_report()
    r["findings"] = [finding("F0")]
    v = ReportView(r)
    p = patch([{"op": "addFinding", "finding": finding("F1")},
               {"op": "addFinding", "finding": finding("F0", text="again")}])
    with pytest.raises(ValueError):
        v.apply_data_ops(p, 2)
    assert v.version == 1 and [f["id"] for f in v.snapshot()["findings"]] == ["F0"]
    dup_in_patch = patch([{"op": "addFinding", "finding": finding("F2")},
                          {"op": "addFinding", "finding": finding("F2")}])
    with pytest.raises(ValueError):
        v.apply_data_ops(dup_in_patch, 2)
    ok = patch([{"op": "removeFinding", "findingId": "F0"}, {"op": "addFinding", "finding": finding("F0")}])
    v.apply_data_ops(ok, 2)


def test_apply_data_ops_all():
    r = base_report()
    r["assumptions"] = [{"id": "A1", "text": "old text", "status": "open"}]
    r["findings"] = [finding("F0")]
    v = ReportView(r)
    p = patch([
        {"op": "addFinding", "finding": finding("F1")},
        {"op": "removeFinding", "findingId": "nope"},
        {"op": "setAssumption", "assumptionId": "A1", "status": "pass"},
        {"op": "setAssumption", "assumptionId": "A2", "status": "open", "text": "New assumption"},
        {"op": "setAssumption", "assumptionId": "A3", "status": "open"},
        {"op": "addSource", "source": src(5, "https://e.example/q")},
        {"op": "addSource", "source": src(5, "https://e.example/other")},
        {"op": "setScenario", "scenario": {"market": "FR", "funding": "angel"}},
        {"op": "setThesis", "thesis": "Another thesis statement"},
        {"op": "setScore", "dimension": "market", "score": 8},
        {"op": "adjustScore", "dimension": "problem", "delta": 1, "evidence": "reason"},
    ])
    pending = v.apply_data_ops(p, 2)
    s = v.snapshot()
    assert v.version == 2 and s["version"] == 2
    assert [f["id"] for f in s["findings"]] == ["F0", "F1"]
    assert s["assumptions"][0] == {"id": "A1", "text": "old text", "status": "pass"}
    assert s["assumptions"][1] == {"id": "A2", "text": "New assumption", "status": "open"}
    assert len(s["assumptions"]) == 2 and len(v.warnings) == 1 and "A3" in v.warnings[0]
    assert [x["id"] for x in s["sources"]] == [1, 4, 5]
    assert s["scenario"] == {"market": "FR", "funding": "angel"}
    assert s["thesis"] == "Another thesis statement"
    assert [o["op"] for o in pending] == ["setScore", "adjustScore"]
    assert pending[1]["delta"] == 1
    assert all(d["score"] == 5.0 for d in s["dimensions"])
    v.apply_data_ops(patch([{"op": "removeFinding", "findingId": "F1"}]), 3)
    assert [f["id"] for f in v.snapshot()["findings"]] == ["F0"]
