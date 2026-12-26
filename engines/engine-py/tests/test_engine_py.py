import json

import mye_engine


def _call(op, payload):
    return json.loads(mye_engine.call(json.dumps({"op": op, "input": payload})))


def test_version():
    assert mye_engine.__version__


def test_sensitivity_filter():
    r = _call("sensitivity.filter", {"text": "I build APIs. I feel stressed."})
    assert r["ok"] is True
    assert len(r["output"]["kept"]) == 1


def test_score_overall():
    dims = [{"key": "gtm", "label": "GTM", "weight": 1.0, "score": 7.0, "owner": "bizdev"}]
    r = _call("score.overall", {"dimensions": dims})
    assert r["ok"] is True
    assert r["output"]["verdict"] == "go"


def test_unknown_op_is_error_envelope():
    r = _call("nope.nope", {})
    assert r["ok"] is False
    assert r["error"]["code"]


def test_garbage_is_error_envelope():
    assert json.loads(mye_engine.call("not json"))["ok"] is False


def _golden_c_report():
    # ADR-0002 case C: well-evidenced weak idea, bootstrapped lens, customer scored 3.
    keys = ["market", "problem", "customer", "competition", "regulatory",
            "feasibility", "gtm", "economics", "founder"]
    scores = [8, 9, 3, 8, 8, 9, 8, 9, 8]
    return {
        "ideaId": "golden", "version": 1, "scoringModel": 2,
        "scenario": {"market": "US", "funding": "bootstrapped"},
        "thesis": "A thesis that is long enough.",
        "dimensions": [{"key": k, "label": k, "weight": 1.0, "score": s, "owner": "cfo"}
                       for k, s in zip(keys, scores, strict=True)],
        "findings": [{"id": f"f-{k}-{n}", "persona": "intel", "text": "t", "dimension": k,
                      "grounding": {"kind": "cited", "sourceIds": [n]}}
                     for k in keys for n in (1, 2, 3)],
        "assumptions": [],
        "sources": [{"id": n, "title": "s", "publisher": "p", "kind": "docs", "url": "https://x.dev"}
                    for n in (1, 2, 3)],
        "createdAt": "2026-12-26T00:00:00Z",
    }


def test_score_assess_golden_case_c():
    r = _call("score.assess", {"report": _golden_c_report()})
    assert r["ok"] is True, r
    out = r["output"]
    assert abs(out["overall"] - 137 / 18) < 1e-9
    assert out["verdict"] == "no-go"
    assert out["confidence"] == "high"
    assert out["dealbreakers"] == [{"dimension": "customer", "score": 3.0, "confidence": "high"}]
