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

# One list, one test. A persona rationale that matches one of these argues from missing evidence ("I could not
# verify this") instead of from what the idea is. Missing evidence lowers confidence, which the engine
# computes; it must not leak into the score. Case-insensitive, searched anywhere in the rationale.
_GAP = (r"(evidence|sources?|citations?|information|research|"
        r"data(?!\s+(protection|privacy|processing|subject|controller|residency)))")
EVIDENCE_GAP_PATTERNS: tuple[str, ...] = (
    rf"\bno (supporting |direct |reliable |hard |public |cited |verified )*{_GAP}\b",
    rf"\b(lack|lacks|lacking|absence of)\b[^.;]{{0,30}}\b{_GAP}\b",
    r"\b(unverified|unverifiable|unsupported|unconfirmed|unsourced|uncited)\b",
    r"\bnot (yet )?(verified|validated|confirmed|sourced|cited|supported)\b",
    r"\b(could not|couldn't|cannot|can't|unable to|did not|didn't|failed to)\b[^.;]{0,20}"
    r"\b(find|verify|confirm|validate|source|locate)\b",
    rf"\b(insufficient|inadequate|limited|thin|sparse|scarce|little)\b[^.;]{{0,20}}\b{_GAP}\b",
    rf"\bnot (enough|sufficient)\b[^.;]{{0,20}}\b{_GAP}\b",
    r"\b(inputs?|numbers?|figures?|values?|estimates?|assumptions?)\b[^.;]{0,40}\b(is|are|remains?|stay|stays)\b"
    r"[^.;]{0,15}\b(an? )?(assumptions?|assumed|guesses|guess|unverified)\b",
    r"\bonly (assumptions|assumed|guesses|estimates)\b",
    r"\b(based|relies|relying|rests?) (solely |only |purely )?on (assumptions|guesses)\b",
)
_GAP_RX = tuple(re.compile(p, re.I) for p in EVIDENCE_GAP_PATTERNS)


def evidence_gap_match(rationale: str) -> str | None:
    """The first text in `rationale` that argues from missing evidence, or None."""
    for rx in _GAP_RX:
        if m := rx.search(rationale):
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
