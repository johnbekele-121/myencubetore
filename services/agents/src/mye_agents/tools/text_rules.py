"""Output hygiene for persona-written text: no tool field names, no long floats (read by founders).

The field-name list comes from the engine contract (camelCase property names in engine.schema.json), not a
hand-kept list. Product names with inner capitals (iPhone, PharmGo) are not engine fields and pass.
"""

from __future__ import annotations

import re
from functools import cache
from typing import Any

from mye_kit.schemas import load_schema

_CAMEL = re.compile(r"^[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)+$")
_LONG_FLOAT = re.compile(r"(?<![\d.])\d+\.\d{4,}(?!\d)")
_MAX_TEXT = 2000


def _walk(node: Any, acc: set[str]) -> None:
    if isinstance(node, dict):
        acc.update(k for k in node.get("properties", {}) if _CAMEL.match(k))
        for v in node.values():
            _walk(v, acc)
    elif isinstance(node, list):
        for v in node:
            _walk(v, acc)


@cache
def engine_field_names() -> frozenset[str]:
    names: set[str] = set()
    _walk(load_schema("engine"), names)
    return frozenset(names)


@cache
def _field_rx() -> re.Pattern[str]:
    names = sorted(engine_field_names(), key=len, reverse=True)
    return re.compile(r"(?<!\w)(" + "|".join(names) + r")(?!\w)")


def _words(name: str) -> str:
    return re.sub(r"(?<=[a-z0-9])([A-Z])", lambda m: " " + m.group(1).lower(), name)


def text_problems(text: str) -> list[str]:
    """One message per offending token in `text`."""
    out: list[str] = []
    for m in dict.fromkeys(_field_rx().findall(text)):
        out.append(
            f"{m!r} is a tool field name; write it in plain words, for example "
            f"'{_words(m)} of 2.7' with the number rounded to one decimal"
        )
    for tok in dict.fromkeys(_LONG_FLOAT.findall(text)):
        out.append(f"{tok!r} has too many decimals; round to one decimal ({float(tok):.1f})")
    return out


def _fields(o: dict[str, Any]) -> list[tuple[str, Any]]:
    kind = o.get("op")
    f = o.get("finding") if isinstance(o.get("finding"), dict) else {}
    g = f.get("grounding") if isinstance(f.get("grounding"), dict) else {}
    if kind == "addFinding":
        return [("finding.text", f.get("text")), ("finding.grounding.method", g.get("method"))]
    if kind in ("setScore", "adjustScore"):
        return [("rationale", o.get("rationale")), ("wouldChange", o.get("wouldChange"))]
    if kind == "setThesis":
        return [("thesis", o.get("thesis"))]
    if kind == "setAssumption":
        return [("text", o.get("text"))]
    return []


def text_errors(ops: list[Any]) -> list[tuple[str, str]]:
    """(path, message) for every persona-written text field with a field name or a long float."""
    out: list[tuple[str, str]] = []
    for i, o in enumerate(ops):
        if not isinstance(o, dict):
            continue
        for name, value in _fields(o):
            if isinstance(value, str) and len(value) <= _MAX_TEXT:
                out.extend((f"ops[{i}].{name}", m) for m in text_problems(value))
    return out
