# ruff: noqa: E501
"""Clarification questions: strict shapes, deterministic checks, validation of model output, outcome sentences.

Pure functions, no I/O. A question's options each carry one stored action (keep, drop, merge, retype, update,
none) that never leaves the service: the payload shows only value, label and description. Everything a model
proposes is validated here (shape, ids, scope, types, length, sensitivity filter) before it is stored or applied.
"""

from __future__ import annotations

import json
import logging
import re
import unicodedata
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, ValidationError

from .models import MAX_FACT_TEXT, NodeType, has_amount, tier_for

log = logging.getLogger(__name__)

MAX_REVIEW_QUESTIONS = 6
MAX_OPTIONS = 5
MAX_OPEN = 30
MAX_EXISTING = 120
MAX_QUESTION_FACTS = 6
KINDS = ("conflict", "duplicate", "ambiguous", "unclear-type", "missing-detail")
NODE_TYPES: tuple[str, ...] = NodeType.__args__  # type: ignore[attr-defined]
QUOTE = 80

# Which fact types a relation may point at; when a fact is retyped, relations to it that no longer fit are removed.
REL_TARGETS: dict[str, frozenset[str]] = {
    "HAS_SKILL": frozenset({"Skill"}), "WORKED_AT": frozenset({"Org"}), "WORKED_IN": frozenset({"Domain"}),
    "BUILT": frozenset({"Asset", "Idea"}), "KNOWS_DOMAIN": frozenset({"Domain"}), "HAS_ASSET": frozenset({"Asset"}),
    "TARGETS": frozenset({"Goal", "Idea", "Domain"}), "CONSTRAINED_BY": frozenset({"Constraint"}),
    "PREFERS": frozenset({"Preference"}), "STUDIED_AT": frozenset({"Education", "Org"}),
}

FactIdStr = Annotated[str, Field(pattern=r"^[a-z0-9_]{2,48}$")]
Text = Annotated[str, Field(min_length=2, max_length=MAX_FACT_TEXT)]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Props(_Strict):
    level: Annotated[float, Field(allow_inf_nan=False, ge=0, le=3)] | None = None
    blocking: bool | None = None


class Keep(_Strict):
    type: Literal["keep"]
    keep: Annotated[list[FactIdStr], Field(min_length=1, max_length=MAX_QUESTION_FACTS)]


class Drop(_Strict):
    type: Literal["drop"]
    ids: Annotated[list[FactIdStr], Field(min_length=1, max_length=MAX_QUESTION_FACTS)]


class Merge(_Strict):
    type: Literal["merge"]
    ids: Annotated[list[FactIdStr], Field(min_length=2, max_length=MAX_QUESTION_FACTS)]
    nodeType: NodeType
    text: Text
    props: Props | None = None


class Retype(_Strict):
    type: Literal["retype"]
    factId: FactIdStr
    nodeType: NodeType


class Update(_Strict):
    type: Literal["update"]
    factId: FactIdStr
    text: Text | None = None
    props: Props | None = None


class NoAction(_Strict):
    type: Literal["none"]


Action = Annotated[Keep | Drop | Merge | Retype | Update | NoAction, Field(discriminator="type")]
_ACTION = TypeAdapter(Action)


class OptionDraft(_Strict):
    label: Annotated[str, Field(min_length=1, max_length=120)]
    description: Annotated[str, Field(min_length=1, max_length=240)] | None = None
    action: Action


class QuestionDraft(_Strict):
    kind: Literal["conflict", "duplicate", "ambiguous", "unclear-type", "missing-detail"]
    text: Annotated[str, Field(min_length=5, max_length=300)]
    why: Annotated[str, Field(min_length=1, max_length=240)] | None = None
    factIds: Annotated[list[FactIdStr], Field(min_length=1, max_length=MAX_QUESTION_FACTS)]
    allowOther: bool = False
    options: Annotated[list[OptionDraft], Field(max_length=MAX_OPTIONS)]


@dataclass
class Draft:
    """A validated question ready to store. `options` carry values o1..oN and their stored action."""

    kind: str
    text: str
    fact_ids: list[str]
    options: list[dict[str, Any]]
    allow_other: bool
    why: str | None = None


@dataclass
class Stats:
    kept: int = 0
    dropped: dict[str, int] = field(default_factory=dict)

    def drop(self, reason: str) -> None:
        self.dropped[reason] = self.dropped.get(reason, 0) + 1


# ---------- helpers ----------
def norm_key(text: str) -> str:
    """Normalised text for equality: NFKC, casefold, punctuation and spacing ignored."""
    s = unicodedata.normalize("NFKC", text).casefold()
    return re.sub(r"[\W_]+", " ", s).strip()


def quote(text: str, limit: int = QUOTE) -> str:
    return text if len(text) <= limit else text[: limit - 1] + "…"


def pair_key(a: str, b: str) -> frozenset[str]:
    return frozenset((a, b))


def pairs_of(ids: list[str]) -> set[frozenset[str]]:
    return {pair_key(a, b) for i, a in enumerate(ids) for b in ids[i + 1 :]}


def parse_json_object(text: str) -> dict[str, Any]:
    """The first JSON object in a reply (a markdown fence or prose around it is ignored)."""
    i = text.find("{")
    if i < 0:
        raise ValueError("no JSON object in the reply")
    data, _ = json.JSONDecoder().raw_decode(text, i)
    if not isinstance(data, dict):
        raise ValueError("expected a JSON object")
    return data


def parse_review(text: str) -> list[Any]:
    """Top-level shape: {"questions": [...]} and no other keys. Extra questions are cut in `validate_review`."""
    data = parse_json_object(text)
    qs = data.get("questions")
    if set(data) != {"questions"} or not isinstance(qs, list):
        raise ValueError("expected an object with only a questions array")
    if len(qs) > 50:  # bounded work on a runaway reply
        raise ValueError("too many questions")
    return qs


# ---------- action validation ----------
def validate_action(
    raw: Any, qfacts: dict[str, dict[str, Any]], check: Callable[[str], bool]
) -> dict[str, Any] | None:
    """Canonical action dict, or None when it is invalid or reaches outside the question's facts.
    `qfacts`: the question's facts by id (current state). `check(text)`: True when text may be stored."""
    try:
        a = _ACTION.validate_python(raw) if not isinstance(raw, BaseModel) else raw
    except ValidationError:
        return None

    def ok_text(t: str, tier: str) -> bool:
        return check(t) and not (tier != "private" and has_amount(t))

    def props_ok(p: Props | None, ftype: str) -> bool:
        if p is None:
            return True
        return (p.level is None or ftype == "Skill") and (p.blocking is None or ftype == "Constraint")

    if isinstance(a, NoAction):
        return {"type": "none"}
    if isinstance(a, Keep):
        if len(set(a.keep)) != len(a.keep) or not set(a.keep) <= set(qfacts):
            return None
        return a.model_dump(exclude_none=True)
    if isinstance(a, Drop):
        if len(set(a.ids)) != len(a.ids) or not set(a.ids) <= set(qfacts):
            return None
        return a.model_dump(exclude_none=True)
    if isinstance(a, Merge):
        if len(set(a.ids)) != len(a.ids) or not set(a.ids) <= set(qfacts):
            return None
        tiers = {qfacts[i]["tier"] for i in a.ids}
        if "private" in tiers or len(tiers) != 1 or a.nodeType == "Finance":
            return None
        if (
            tier_for(a.nodeType) != next(iter(tiers))
            or not ok_text(a.text, next(iter(tiers)))
            or not props_ok(a.props, a.nodeType)
        ):
            return None
        return a.model_dump(exclude_none=True)
    if isinstance(a, Retype):
        f = qfacts.get(a.factId)
        if (f is None or f["tier"] == "private" or a.nodeType == "Finance" or a.nodeType == f["nodeType"]
                or tier_for(a.nodeType) != f["tier"]):  # a type change never moves a fact between tiers
            return None
        return a.model_dump(exclude_none=True)
    if isinstance(a, Update):
        f = qfacts.get(a.factId)
        if f is None or f["tier"] == "private" or (a.text is None and a.props is None):
            return None
        if a.props is not None and a.props.model_dump(exclude_none=True) == {}:
            return None
        if a.text is not None and not ok_text(a.text, f["tier"]):
            return None
        if not props_ok(a.props, f["nodeType"]):
            return None
        return a.model_dump(exclude_none=True)
    return None


def action_ids(action: dict[str, Any]) -> list[str]:
    t = action["type"]
    if t == "keep":
        return list(action["keep"])
    if t in ("drop", "merge"):
        return list(action["ids"])
    if t in ("retype", "update"):
        return [action["factId"]]
    return []


# ---------- review output ----------
def validate_review(
    raw_questions: list[Any],
    facts: dict[str, dict[str, Any]],
    new_ids: set[str],
    covered: set[frozenset[str]],
    check: Callable[[str], bool],
) -> tuple[list[Draft], Stats]:
    """`facts`: the review's input facts by id (the only ids a question may name). A question must involve at
    least one new fact. `covered`: pairs already asked (updated in place). Invalid questions are dropped, counted."""
    out: list[Draft] = []
    st = Stats()
    for raw in raw_questions:
        if st.kept >= MAX_REVIEW_QUESTIONS:  # keep the first valid ones in the model's order
            st.drop("over_limit")
            continue
        try:
            q = QuestionDraft.model_validate(raw)
        except ValidationError:
            st.drop("shape")
            continue
        ids = q.factIds
        if len(set(ids)) != len(ids) or not set(ids) <= set(facts):
            st.drop("unknown_fact")
            continue
        if not set(ids) & new_ids:
            st.drop("no_new_fact")
            continue
        if q.kind in ("conflict", "duplicate") and len(ids) < 2:
            st.drop("too_few_facts")
            continue
        pairs = pairs_of(ids)
        if pairs & covered:
            st.drop("pair_covered")
            continue
        if not check(q.text) or (q.why is not None and not check(q.why)):
            st.drop("sensitive_text")
            continue
        qfacts = {i: facts[i] for i in ids}
        options: list[dict[str, Any]] = []
        for o in q.options:
            action = validate_action(o.action, qfacts, check)
            if action is None or not check(o.label):
                continue
            # the description comes from the action, never from the model: a label cannot misstate what happens
            options.append({"value": f"o{len(options) + 1}", "label": o.label,
                            "description": describe(action, ids, texts_of(qfacts)), "action": action})
        if len(options) < 2 and not q.allowOther:
            st.drop("few_options")
            continue
        covered |= pairs
        out.append(Draft(q.kind, q.text, ids, options, q.allowOther, q.why))
        st.kept += 1
    return out, st


# ---------- deterministic checks ----------
def duplicate_drafts(
    new: list[dict[str, Any]], existing: list[dict[str, Any]]
) -> tuple[list[Draft], set[frozenset[str]]]:
    """One `duplicate` question per new fact whose normalised text equals an earlier fact's (existing first)."""
    out: list[Draft] = []
    covered: set[frozenset[str]] = set()
    first_of: dict[str, dict[str, Any]] = {}
    for f in existing:
        k = norm_key(f["text"])
        if k:
            first_of.setdefault(k, f)
    for f in new:
        k = norm_key(f["text"])
        if not k:
            continue
        g = first_of.get(k)
        if g is None:
            first_of[k] = f
            continue
        priv = "private" in (f["tier"], g["tier"])
        text = (
            "Two facts say the same thing. Are they the same?"
            if priv
            else f'"{quote(g["text"])}" appears twice. Is it the same thing?'
        )
        covered.add(pair_key(g["id"], f["id"]))
        out.append(
            Draft(
                "duplicate",
                text,
                [g["id"], f["id"]],
                [
                    {
                        "value": "o1",
                        "label": "Same thing: keep one",
                        "description": describe({"type": "keep", "keep": [g["id"]]}, [g["id"], f["id"]],
                                                texts_of({g["id"]: g, f["id"]: f})),
                        "action": {"type": "keep", "keep": [g["id"]]},
                    },
                    {"value": "o2", "label": "Different: keep both", "description": describe({"type": "none"}, [], {}),
                     "action": {"type": "none"}},
                ],
                False,
                "The same wording was found twice.",
            )
        )
    return out, covered


_NUMBERS = {
    w: n
    for n, w in enumerate(
        ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty"]
    )
}
_YEARS = re.compile(r"\b(\d{1,2}|" + "|".join(_NUMBERS) + r")\s+years?\s+of\s+([^.;,\n]+)", re.I)


def years_of(text: str) -> tuple[int, str] | None:
    m = _YEARS.search(text)
    if not m:
        return None
    n = m.group(1).lower()
    return (int(n) if n.isdigit() else _NUMBERS[n]), norm_key(m.group(2))


_VAGUE = re.compile(r"\b(?:good (?:with|at)|some experience (?:with|in)|familiar with)\b", re.I)
_LEVEL_OPTIONS = (
    ("Used it in paid work for two years or more", 3),
    ("Built a few projects with it", 2),
    ("Courses or self-study only", 1),
)


def fake_review(payload: dict[str, Any]) -> dict[str, Any]:
    """Offline review (MYE_FAKE_LLM=1): one `conflict` per pair of facts that state a different number of years
    for the same subject, then one `missing-detail` per new Skill that is vague ("good with X"). tools/mock-llm.mjs produces the same reply for the same payload."""
    facts = payload["facts"]
    asked = {pair_key(a, b) for a, b in payload.get("alreadyAsked", [])}
    out: list[dict[str, Any]] = []
    for j, b in enumerate(facts):
        if not b.get("new"):
            continue
        yb = years_of(b["text"])
        if yb is None:
            continue
        for a in facts[:j]:
            ya = years_of(a["text"])
            if ya is None or ya[1] != yb[1] or ya[0] == yb[0] or pair_key(a["id"], b["id"]) in asked:
                continue
            out.append(
                {
                    "kind": "conflict",
                    "text": "These two facts give a different number of years for the same subject. Which one is right?",
                    "why": "The durations do not match.",
                    "factIds": [a["id"], b["id"]],
                    "allowOther": True,
                    "options": [
                        {
                            "label": f'Keep the first: "{quote(a["text"], 60)}"',
                            "action": {"type": "keep", "keep": [a["id"]]},
                        },
                        {
                            "label": f'Keep the second: "{quote(b["text"], 60)}"',
                            "action": {"type": "keep", "keep": [b["id"]]},
                        },
                        {"label": "Keep both", "action": {"type": "none"}},
                    ],
                }
            )
            asked.add(pair_key(a["id"], b["id"]))
            if len(out) >= MAX_REVIEW_QUESTIONS:
                return {"questions": out}
    for f in facts:  # then vague skills (conflicts and duplicates come first when the cap is tight)
        if len(out) >= MAX_REVIEW_QUESTIONS:
            break
        if f.get("new") and f["type"] == "Skill" and _VAGUE.search(f["text"]):
            out.append(
                {
                    "kind": "missing-detail",
                    "text": f'How strong is this skill: "{quote(f["text"], 60)}"?',
                    "why": "The statement has no duration, level or result.",
                    "factIds": [f["id"]],
                    "allowOther": True,
                    "options": [
                        {"label": label, "action": {"type": "update", "factId": f["id"], "props": {"level": lvl}}}
                        for label, lvl in _LEVEL_OPTIONS
                    ],
                }
            )
    return {"questions": out}


def fake_answer(payload: dict[str, Any]) -> dict[str, Any]:
    """Offline free-text mapping: update the question's first fact with the (already filtered) text."""
    return {
        "action": {
            "type": "update",
            "factId": payload["facts"][0]["id"],
            "text": payload["answer"][:MAX_FACT_TEXT],
        }
    }


# ---------- sentences derived from actions ----------
def _n(count: int) -> str:
    return f"{count} fact" + ("" if count == 1 else "s")


def texts_of(facts: dict[str, dict[str, Any]]) -> dict[str, str]:
    """Quotable text by fact id. Private-tier facts are left out, so no sentence ever quotes them."""
    return {i: f["text"] for i, f in facts.items() if f["tier"] != "private"}


def outcome_sentence(action: dict[str, Any], texts: dict[str, str], removed: int) -> str:
    """What changed, in one sentence. An id missing from `texts` is private: it is counted, never quoted."""
    t = action["type"]
    if t == "keep":
        kept = action["keep"]
        what = f'"{quote(texts[kept[0]])}"' if len(kept) == 1 and kept[0] in texts else _n(len(kept))
        return f"Kept {what} and removed {_n(removed)}." if removed else f"Kept {what}; nothing was removed."
    if t == "drop":
        return f"Removed {_n(removed)}."
    if t == "merge":
        if action["ids"][0] not in texts:
            return f"Merged {_n(len(action['ids']))} into 1 fact."
        return f'Merged {_n(len(action["ids"]))} into "{quote(action["text"])}".'
    if t == "retype":
        what = f'"{quote(texts[action["factId"]])}"' if action["factId"] in texts else "1 fact"
        return f"Changed the kind of {what} to {action['nodeType']}."
    if t == "update":
        if action["factId"] not in texts:
            return "Updated 1 fact."
        return f'Updated "{quote(action.get("text") or texts[action["factId"]])}".'
    return "Left the facts as they are."


def describe(action: dict[str, Any], qids: list[str], texts: dict[str, str]) -> str:
    """The option description, from the stored action (deterministic). `qids`: the question's facts."""
    t = action["type"]
    if t == "keep":
        kept = action["keep"]
        gone = [i for i in qids if i not in kept]
        if not gone:
            return "Keeps all the facts."
        if len(kept) == 1 and kept[0] in texts:
            return f'Keeps "{quote(texts[kept[0]], 60)}" and removes {_n(len(gone))}.'
        return f"Keeps {_n(len(kept))} and removes {_n(len(gone))}."
    if t == "drop":
        ids = action["ids"]
        if len(ids) == 1 and ids[0] in texts:
            return f'Removes 1 fact: "{quote(texts[ids[0]], 60)}".'
        return f"Removes {_n(len(ids))}."
    if t == "merge":
        if action["ids"][0] not in texts:
            return f"Merges {_n(len(action['ids']))} into one."
        return f'Merges {_n(len(action["ids"]))} into: "{quote(action["text"], 60)}".'
    if t == "retype":
        return f"Changes the kind of fact to {action['nodeType']}."
    if t == "update":
        if action["factId"] not in texts:
            return "Changes the details of 1 fact."
        if action.get("text"):
            return f'Changes the text to: "{quote(action["text"], 60)}".'
        p = action.get("props") or {}
        bits = ([f"Sets the skill level to {p['level']:g} out of 3."] if "level" in p else []) + (
            ["Marks this as a blocking constraint." if p["blocking"] else "Marks this as not blocking."]
            if "blocking" in p else [])
        return " ".join(bits)
    return "Leaves the facts as they are."


DISMISSED = "Dismissed; the facts were left as they are."
AUTO_DISMISSED = "Closed automatically: the facts it asked about were removed."
