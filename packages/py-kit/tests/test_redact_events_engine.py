import logging

import pytest
from mye_kit.engine import EngineClient, EngineError, LocalTransport
from mye_kit.events import LocalBus
from mye_kit.redact import MASK, RedactingFilter, redact, redact_obj, register_secret


@pytest.mark.parametrize("secret", [
    # nosemgrep: generic.secrets.security.detected-aws-access-key-id-value.detected-aws-access-key-id-value -- synthetic key for redaction test  # noqa: E501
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


def test_engine_client_local_and_unknown_op():
    c = EngineClient(LocalTransport(lambda op, inp: {"op": op, "n": inp["n"] * 2}))
    assert c.call("score.overall", {"n": 2}) == {"op": "score.overall", "n": 4}
    with pytest.raises(EngineError):
        c.call("score.magic", {})


def test_register_secret_masks_exact_values_everywhere():
    secret = "fake-proxy-credential-0000"  # noqa: S105
    assert secret in f"x {secret}"  # not matched by any built-in pattern
    assert redact(f"x {secret}") == f"x {secret}"
    register_secret(secret)
    register_secret("short")  # < 8 chars ignored
    assert redact(f"x {secret} y short") == f"x {MASK} y short"
    assert redact_obj({"a": [f"k={secret}"], "n": 1}) == {"a": [f"k={MASK}"], "n": 1}
