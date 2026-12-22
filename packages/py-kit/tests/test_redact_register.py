from __future__ import annotations

from mye_kit.redact import redact, register_secret, unregister_secret

FAKE = "sk-test-0000000000000000"


def test_unregister_stops_masking():
    value = "plain-fake-value-1234"
    register_secret(value)
    assert redact(f"x {value}") == "x [REDACTED]"
    unregister_secret(value)
    assert redact(f"x {value}") == f"x {value}"
    unregister_secret(value)  # unknown value is a no-op
    unregister_secret(FAKE)


def test_min_len_rules():
    register_secret("abcde")
    assert redact("abcde") == "abcde"  # below default 8: ignored
    register_secret("abcde", min_len=4)
    assert redact("abcde") == "[REDACTED]"
    unregister_secret("abcde")
    register_secret("abc", min_len=1)  # floor is 4
    assert redact("abc") == "abc"
