"""Pre-validation of persona score ops (ADR-0002): the model gets a precise ToolError before anything is sent.

The engine (`score.applyPatch`) and the API stay the authority; this mirrors their rules for scoring model 2
and adds the rationale guard, which only exists here (the API does not apply the heuristic).
"""

from __future__ import annotations

import re
from typing import Any

MIN_RATIONALE = 20
MAX_EVIDENCE_IDS = 12
SCORE_MIN, SCORE_MAX = 1, 10
MAX_DELTA = 2

# One list, one test. A QUALITY NUDGE, NOT ENFORCEMENT: it catches the first-person or epistemic phrasing of
# a rationale that argues from the persona's own missing evidence ("I could not verify this", "no evidence",
# "unverified", "not yet confirmed") instead of from what the idea is. The real controls are the prompt rule
# and the engine, which turns missing evidence into confidence and never into the score; the API does not
# apply this heuristic. Patterns are deliberately narrow: ordinary argument about the idea's world ("couriers
# cannot find a cheaper alternative", "incumbents lack a data moat") must pass, so none matches on a bare verb
# or noun.
# Case-insensitive, searched anywhere in the rationale.
_STUDY = r"(evidence|data|information|sources?|citations?)"
_FIRST = r"\b(i|we)\b"
EVIDENCE_GAP_PATTERNS: tuple[str, ...] = (
    r"\bno (supporting |direct |reliable |hard |cited |verified )*evidence\b",
    rf"\bno {_STUDY} (was|were) (found|available|provided)\b",
    r"\b(unverified|unverifiable|unconfirmed|unsourced|uncited)\b",
    r"\bnot (yet )?(verified|confirmed|sourced|cited)\b",
    rf"{_FIRST} (could not|couldn't|cannot|can't|was unable to|were unable to|did not|didn't|failed to) "
    r"(find|verify|confirm|locate|source)\b",
    r"\bcould not be (verified|confirmed|found|sourced|located)\b",
    rf"\b(insufficient|inadequate) {_STUDY}\b",
    rf"\bnot (enough|sufficient) {_STUDY}\b",
    r"\b(every|all) (inputs?|numbers|figures|estimates) (is|are) (an? )?(assumptions?|assumed|guesses)\b",
    r"\b(based|relies|relying|rests?) (solely |only |purely )?on (assumptions|guesses)\b",
)
_GAP_RX = tuple(re.compile(p, re.I) for p in EVIDENCE_GAP_PATTERNS)
MAX_RATIONALE = 600  # the contract's bound; longer text is the schema's to refuse, never regex input


def evidence_gap_match(rationale: str) -> str | None:
    """The first text in `rationale` that argues from missing evidence, or None."""
    if len(rationale) > MAX_RATIONALE:
        return None
    for rx in _GAP_RX:
        if m := rx.search(rationale):
            return m.group(0)
    return None


# Only the `founder` persona may talk about the person building the idea (_shared.md, Builder context).
# A DETECTOR for the eval invariant and tests, never a runtime refusal. Narrow on purpose: "house builders
# lack tools", "founder-led sales" and "the founder reports three buyers" are ordinary market argument.
_WHO = r"(builder|founder)"
_APOS = r"['\u2019]"  # straight or typographic apostrophe
BUILDER_MENTION_PATTERNS: tuple[str, ...] = (
    r"\bbuilder\s+(graph|profile)\b",
    rf"\b(the|this|our)\s+{_WHO}({_APOS}s)?\s+(skills|experience|background|gaps?|capacity|hours|team)\b",
    rf"\bthe\s+{_WHO}\s+(has|lacks|cannot|can{_APOS}t|already\s+knows)\b",
)
_MENTION_RX = tuple(re.compile(p, re.I) for p in BUILDER_MENTION_PATTERNS)


def builder_mention(text: str) -> str | None:
    """The first text in `text` that talks about the builder, or None."""
    for rx in _MENTION_RX:
        if m := rx.search(text):
            return m.group(0)
    return None


def _is_int(v: Any) -> bool:
    return (isinstance(v, int) and not isinstance(v, bool)) or (isinstance(v, float) and v.is_integer())


def finding_dimensions(
    report: dict[str, Any], earlier: list[dict[str, Any]], ops: list[Any]
) -> dict[str, str | None]:
    """finding id -> dimension after the report snapshot, this persona's earlier patches and `ops` all ran."""
    dims: dict[str, str | None] = {f["id"]: f.get("dimension") for f in report.get("findings", [])}
    for o in [*earlier, *ops]:
        if not isinstance(o, dict):
            continue
        if o.get("op") == "addFinding" and isinstance(o.get("finding"), dict) and o["finding"].get("id"):
            dims[o["finding"]["id"]] = o["finding"].get("dimension")
        elif o.get("op") == "removeFinding":
            dims.pop(o.get("findingId"), None)
    return dims


def score_errors(
    ops: list[Any], owns: set[str], dims: dict[str, str | None], *, strict: bool
) -> list[tuple[str, str]]:
    """(path, message) per problem in the setScore / adjustScore ops. `strict` = scoring model 2."""
    out: list[tuple[str, str]] = []
    for i, o in enumerate(ops):
        if not isinstance(o, dict) or o.get("op") not in ("setScore", "adjustScore"):
            continue
        dim = o.get("dimension")
        if dim not in owns:
            continue  # the ownership check reports this with its own message
        p = f"ops[{i}]"
        rationale = o.get("rationale")
        if isinstance(rationale, str) and (hit := evidence_gap_match(rationale)):
            out.append((f"{p}.rationale", (
                f"argues from missing evidence ({hit!r}). Missing evidence lowers confidence, which the "
                "engine computes; it never changes the score. Rewrite the rationale in terms of the rubric "
                "band criteria the idea meets or fails, and put the missing evidence in wouldChange")))
        if not strict:
            continue
        if o["op"] == "setScore":
            s = o.get("score")
            if not isinstance(s, (int, float)) or isinstance(s, bool) or not _is_int(s) \
                    or not SCORE_MIN <= s <= SCORE_MAX:
                out.append((f"{p}.score", f"must be an integer from {SCORE_MIN} to {SCORE_MAX} (got {s!r}); "
                            "pick the rubric band, then a whole point inside it"))
        else:
            d = o.get("delta")
            if not isinstance(d, (int, float)) or isinstance(d, bool) or not _is_int(d) or d == 0 \
                    or abs(d) > MAX_DELTA:
                out.append((f"{p}.delta", f"must be a non-zero integer from -{MAX_DELTA} to {MAX_DELTA} "
                            f"(got {d!r})"))
        if not isinstance(rationale, str) or len(rationale.strip()) < MIN_RATIONALE:
            out.append((f"{p}.rationale", f"required, at least {MIN_RATIONALE} characters: one or two "
                        "sentences naming the rubric band criteria the idea meets"))
        ids = o.get("evidenceIds")
        if not isinstance(ids, list) or not ids:
            out.append((f"{p}.evidenceIds", "required: ids of your findings on this dimension that justify "
                        "the score (add them with addFinding and explicit ids, in this or an earlier call)"))
            continue
        if len(ids) > MAX_EVIDENCE_IDS:
            out.append((f"{p}.evidenceIds", f"at most {MAX_EVIDENCE_IDS} ids (got {len(ids)})"))
        for fid in dict.fromkeys(x for x in ids if isinstance(x, str)):
            if fid not in dims:
                out.append((f"{p}.evidenceIds", f"{fid!r} is not a finding in the report or in your "
                            "patches; add it with addFinding first (same call is fine), use that exact id"))
            elif dims[fid] != dim:
                where = f"on {dims[fid]!r}" if dims[fid] else "with no dimension"
                out.append((f"{p}.evidenceIds", f"{fid!r} is a finding {where}, not {dim!r}; cite only "
                            f"findings whose dimension is {dim!r}"))
    return out
