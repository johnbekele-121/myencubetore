# ruff: noqa: E501
"""Pre-extraction privacy filter. Runs before any model sees imported text.

Two layers, both deterministic and model-free:
1. the Rust `sensitivity.filter` engine op (in-process); if the engine is unavailable, a Python port of
   its categories (`_CORE`) with the same sentence splitting;
2. `_EXTRA`: contact details, government and account ids, political affiliation, nationality, birth and
   age statements, home addresses (the engine stays the source of truth for the categories it owns).

A sentence matching any category is dropped and only counted. The dropped text is never returned,
stored or logged: callers get `{category: count}`.
"""

from __future__ import annotations

import re
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

# Python port of engines/sensitivity (fallback when mye_engine is not importable).
_CORE: tuple[tuple[str, str], ...] = (
    ("health", r"anxi|depress|therap|insomnia|\bsleep|stress|psychiatr|medicat|prescri|mental|overthink"
               r"|diagnos|exhaust|adhd|burn-?out|panic|medical|illness|disease|disabilit|surgery|pregnan"),
    ("body", r"\bweigh|\bkg\b|body fat|\bgym\b|muscle|\bskin\b|\bhair\b|beard|wrinkle|appearance|\bdiet\b"
             r"|\bheight\b|\btall\b|good-looking|attractive"),
    ("faith", r"christian|muslim|jewish|hindu|buddhis|\bfaith\b|relig|\bgod\b|church|mosque|\bpray"
              r"|atheis|\bsikh\b|synagogue|\btemple\b"),
    ("family", r"\buncle\b|\baunt\b|\bfamily\b|\bmother\b|\bfather\b|\bparents?\b|\bwife\b|\bhusband\b"
               r"|girlfriend|boyfriend|sibling|\bmarried\b|\bsingle mom\b|\bchildren\b|\bkids?\b|\bson\b"
               r"|\bdaughter\b|\bbrother\b|\bsister\b|\bmarital\b|\bdivorc"),
    ("lifestyle", r"\bgaming\b|\bps[45]\b|\bboxing\b|\bmarvel\b|\bmovies?\b|\btyres?\b|\btires?\b"),
)

_EXTRA: tuple[tuple[str, str], ...] = (
    ("contact", r"[\w.+-]+@[\w-]+\.[\w.-]+|\+\d[\d\s().-]{7,}\d|\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{3,4}\b|\b\d{9,}\b|\bphone\b|\bmobile number\b"
                r"|\be-?mail\b|\btelegram\b|\bwhatsapp\b|\bsignal handle\b|linkedin\.com|github\.com/|twitter\.com"
                r"|\bx\.com/|\bfacebook\b|\binstagram\b|@\w{3,}"),
    ("address", r"\bhome address\b|\bi live (?:at|in)\b|\blives? at\b|\bpostcode\b|\bpostal code\b|\bzip ?code\b"
                r"|\b\d{1,5}\s+(?:[A-Za-z]+\s+){1,3}(?:street|st|road|rd|avenue|ave|lane|ln|boulevard|blvd"
                r"|drive|dr)\b|\b\d{2}-\d{3}\b"),
    ("government_id", r"\bssn\b|social security|\bpassport\b|national id|\bid card\b|\bpesel\b|\bnip\b|tax id"
                      r"|driver'?s licen[cs]e|\bvisa\b|residence permit|\biban\b|\bsort code\b|\d{3}-\d{2}-\d{4}"
                      r"|(?<!\d)(?:\d[ -]?){13,19}(?!\d)"),
    ("political", r"democrat|republican|conservative|\bliberal\b|socialis|communis|\bparty member\b|political"
                  r"|\bvoted?\b|\belection|left-wing|right-wing|\bactivis|\bunion member\b"),
    ("nationality", r"nationality|\bcitizen|\bnative of\b|\bborn in\b|\bethnic|\brace\b|\bimmigra|\bgender\b"
                    r"|sexual orientation|\bcountry of origin\b|\bmother tongue\b"),
    ("age", r"\bbirthday\b|\bdate of birth\b|\bdob\b|\bborn\b|\bage\b|\baged\b|\b\d{1,2}\s*[- ]?(?:years?|yrs?)"
            r"[- ]?old\b|\b\d{1,2}\s*y/?o\b|\bin my (?:early |mid |late )?(?:twenties|thirties|forties|fifties)\b"),
)

_COMPILED_CORE = tuple((c, re.compile(p, re.I)) for c, p in _CORE)
_COMPILED_EXTRA = tuple((c, re.compile(p, re.I)) for c, p in _EXTRA)
_COMPILED_ALL = _COMPILED_CORE + _COMPILED_EXTRA


@dataclass(frozen=True)
class FilterResult:
    kept: list[str]
    dropped: dict[str, int] = field(default_factory=dict)


def sentences(text: str) -> list[str]:
    """Same split as the engine: newlines and sentence punctuation followed by whitespace."""
    out: list[str] = []
    for line in text.splitlines():
        cur: list[str] = []
        for i, ch in enumerate(line):
            cur.append(ch)
            if ch in ".!?" and i + 1 < len(line) and line[i + 1].isspace():
                out.append("".join(cur).strip())
                cur = []
        tail = "".join(cur).strip()
        if tail:
            out.append(tail)
    return [s for s in out if s]


def classify(sentence: str) -> str | None:
    """Category of a sensitive sentence (first match wins), or None. Pure Python, all layers."""
    for cat, rx in _COMPILED_ALL:
        if rx.search(sentence):
            return cat
    return None


def _classify_extra(sentence: str) -> str | None:
    for cat, rx in _COMPILED_EXTRA:
        if rx.search(sentence):
            return cat
    return None


def _count(into: dict[str, int], cat: str, n: int = 1) -> None:
    into[cat] = into.get(cat, 0) + n


def filter_text(text: str, engine_call: Callable[[str, dict[str, Any]], Any] | None = None) -> FilterResult:
    """Drop sensitive sentences; return the kept ones and per-category counts of what was dropped.

    `engine_call(op, input)` is the engine client's `call`. Engine failure falls back to the Python port.
    """
    dropped: dict[str, int] = {}
    kept: list[str] | None = None
    if engine_call is not None:
        try:
            out = engine_call("sensitivity.filter", {"text": text})
            kept = [str(s) for s in out["kept"]]
            for cat, n in dict(out.get("excluded", {})).items():
                _count(dropped, str(cat), int(n))
        except Exception:  # engine missing or failing: the port below is equivalent
            kept, dropped = None, {}
    if kept is None:
        kept = []
        for s in sentences(text):
            cat = next((c for c, rx in _COMPILED_CORE if rx.search(s)), None)
            if cat is None:
                kept.append(s)
            else:
                _count(dropped, cat)
    final: list[str] = []
    for s in kept:
        cat = _classify_extra(s)
        if cat is None:
            final.append(s)
        else:
            _count(dropped, cat)
    return FilterResult(final, dict(sorted(dropped.items())))
