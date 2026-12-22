import sys

import pytest
from mye_kit.engine import EngineClient, EngineError, InProcessTransport, default_engine

DIMS = [{"key": "gtm", "label": "GTM", "weight": 1.0, "score": 7.0, "owner": "bizdev"}]


def test_score_overall_round_trip():
    out = default_engine().call("score.overall", {"dimensions": DIMS})
    assert out["verdict"] == "go"


def test_error_envelope_becomes_engine_error_with_code():
    with pytest.raises(EngineError, match="bad_input"):
        EngineClient(InProcessTransport()).call("score.overall", {})


def test_unknown_op_is_engine_error():
    with pytest.raises(EngineError, match="unknown engine op"):
        default_engine().call("score.magic", {})
    resp = InProcessTransport().send({"op": "nope", "input": {}})  # bypass client allow-list
    assert resp["ok"] is False and resp["error"]["code"] == "bad_call"


def test_missing_module_raises_engine_unavailable(monkeypatch):
    monkeypatch.setitem(sys.modules, "mye_engine", None)
    with pytest.raises(EngineError, match="engine_unavailable"):
        default_engine().call("score.overall", {"dimensions": DIMS})
