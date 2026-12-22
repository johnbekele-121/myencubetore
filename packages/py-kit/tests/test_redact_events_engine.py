import json
import logging

import pytest
from mye_kit.engine import EngineClient, EngineError, LambdaTransport, LocalTransport
from mye_kit.events import AppSyncPublisher, LocalBus
from mye_kit.redact import MASK, RedactingFilter, redact, redact_obj, register_secret


@pytest.mark.parametrize("secret", [
    "sk-ant-api03-abcdefghijklmnop", "sk-proj-ABCDEFGHIJKLMNOPQRST", "AKIAABCDEFGHIJKLMNOP",
    "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
])
def test_redact_masks_secrets(secret):
    out = redact(f"calling with {secret} now")
    assert secret not in out and MASK in out


def test_redact_key_value():
    assert redact("api_key=supersecret123") == f"api_key={MASK}"


def test_logger_filter(caplog):
    log = logging.getLogger("t")
    log.addFilter(RedactingFilter())
    with caplog.at_level(logging.INFO):
        log.info("key %s", "sk-ant-api03-zzzzzzzzzzzz")
    assert "sk-ant" not in caplog.text


def test_local_bus_jsonl_and_redaction(tmp_path):
    bus = LocalBus(root=tmp_path)
    seen = []
    bus.subscribe(seen.append)
    bus.publish("r9", "text.delta", agentId="ic", text="my key is sk-ant-api03-aaaaaaaaaaaa")
    line = (tmp_path / "events" / "r9.jsonl").read_text()
    assert "sk-ant" not in line and seen[0]["seq"] == 0
    with pytest.raises(ValueError):
        bus.publish("r9", "made.up")


def test_appsync_publisher_signs_and_posts():
    from botocore.credentials import Credentials

    sent = []
    pub = AppSyncPublisher("abc.appsync-api.eu-central-1.amazonaws.com", "eu-central-1",
                           credentials=Credentials("AKIAABCDEFGHIJKLMNOP", "secret"), opener=sent.append)
    pub.publish("r1", "agent.started", agentId="market")
    req = sent[0]
    body = json.loads(req.data)
    assert req.full_url.endswith("/event") and body["channel"] == "runs/r1"
    assert json.loads(body["events"][0])["agentId"] == "market"
    assert "Authorization" in req.headers or "authorization" in {k.lower() for k in req.headers}


def test_engine_client_local_and_unknown_op():
    c = EngineClient(LocalTransport(lambda op, inp: {"op": op, "n": inp["n"] * 2}))
    assert c.call("score.overall", {"n": 2}) == {"op": "score.overall", "n": 4}
    with pytest.raises(EngineError):
        c.call("score.magic", {})


def test_engine_lambda_transport_function_error():
    class Payload:
        def __init__(self, b): self.b = b
        def read(self): return self.b

    class FakeLambda:
        def invoke(self, **kw):
            assert json.loads(kw["Payload"])["op"] == "graph.coverage"
            return {"FunctionError": "Unhandled", "Payload": Payload(b'{"errorMessage":"boom"}')}

    with pytest.raises(EngineError, match="boom"):
        EngineClient(LambdaTransport("engine", FakeLambda())).call("graph.coverage", {})


def test_register_secret_masks_exact_values_everywhere():
    secret = "fake-proxy-credential-0000"  # noqa: S105
    assert secret in f"x {secret}"  # not matched by any built-in pattern
    assert redact(f"x {secret}") == f"x {secret}"
    register_secret(secret)
    register_secret("short")  # < 8 chars ignored
    assert redact(f"x {secret} y short") == f"x {MASK} y short"
    assert redact_obj({"a": [f"k={secret}"], "n": 1}) == {"a": [f"k={MASK}"], "n": 1}
