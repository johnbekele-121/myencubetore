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
