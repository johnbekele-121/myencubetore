"""Redacting logger: secrets never reach logs, events or test snapshots.

Attach RedactingFilter to any stdlib or Powertools logger:
    logger.addFilter(RedactingFilter())
"""

from __future__ import annotations

import json
import logging
import re
import sys
import threading
from typing import Any

MASK = "[REDACTED]"
_PATTERNS = [
    re.compile(r"sk-ant-[A-Za-z0-9_\-]{8,}"),
    re.compile(r"\bsk-[A-Za-z0-9_\-]{16,}"),
    re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b"),
    re.compile(r"(?i)\bbearer\s+[A-Za-z0-9._~+/\-]+=*"),
    re.compile(r"(?i)(aws_secret_access_key|secret_access_key|x-api-key|api[_-]?key)(\s*[=:]\s*)['\"]?[^\s'\",}]+"),
]


_SECRETS: set[str] = set()
_SECRETS_LOCK = threading.Lock()


def register_secret(value: str, *, min_len: int = 8) -> None:
    """Make redact()/redact_obj() mask exact occurrences of a configured secret.

    Values shorter than `min_len` (default 8) are ignored: masking very short strings would mangle
    ordinary text. Callers with short but sensitive values (e.g. custom header values) may lower it,
    but never below 4.
    """
    if isinstance(value, str) and len(value) >= max(min_len, 4):
        with _SECRETS_LOCK:
            _SECRETS.add(value)


def unregister_secret(value: str) -> None:
    """Stop masking an exact value (e.g. after the secret was deleted). Unknown values are ignored."""
    if isinstance(value, str):
        with _SECRETS_LOCK:
            _SECRETS.discard(value)


def redact(text: str) -> str:
    with _SECRETS_LOCK:
        secrets = sorted(_SECRETS, key=len, reverse=True)
    for s in secrets:
        if s in text:
            text = text.replace(s, MASK)
    for pat in _PATTERNS:
        if pat.groups >= 2:
            text = pat.sub(lambda m: f"{m.group(1)}{m.group(2)}{MASK}", text)
        else:
            text = pat.sub(MASK, text)
    return text


def redact_obj(obj: Any) -> Any:
    """Recursively redact strings inside dicts/lists (for event payloads)."""
    if isinstance(obj, str):
        return redact(obj)
    if isinstance(obj, dict):
        return {k: redact_obj(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [redact_obj(v) for v in obj]
    return obj


class RedactingFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        msg = record.getMessage()
        record.msg, record.args = redact(msg), None
        return True


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        out = {"level": record.levelname, "logger": record.name, "msg": record.getMessage()}
        extra = getattr(record, "ctx", None)
        if isinstance(extra, dict):
            out["ctx"] = redact_obj(extra)
        return json.dumps(out, default=str)


def get_logger(name: str, level: int = logging.INFO) -> logging.Logger:
    logger = logging.getLogger(name)
    if not any(isinstance(f, RedactingFilter) for f in logger.filters):
        logger.addFilter(RedactingFilter())
    if not logger.handlers:
        h = logging.StreamHandler(sys.stdout)
        h.setFormatter(JsonFormatter())
        logger.addHandler(h)
    logger.setLevel(level)
    return logger
