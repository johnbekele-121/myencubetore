# ruff: noqa: E501
"""No identity attribute can enter a schema, a persona prompt or the profile code.

Prose that forbids the attributes is fine ("never ..."); a field, enum value, identifier or column named
after one is not.
"""

from __future__ import annotations

import ast
import json
import re
from pathlib import Path

import mye_profile
import pytest

ROOT = Path(__file__).resolve().parents[3]
WORDS = r"nationality|citizenship|\bage\b|birth_?date|birthday|health|medical|religion|faith|ethnic\w*|race|" \
        r"gender|family|marital|spouse|children|appearance|disabilit\w*"
RX = re.compile(WORDS, re.I)
NEGATION = re.compile(r"never|must not|not |no |without|aren't|don't|cannot|excluded|dropped", re.I)
SCHEMAS = sorted((ROOT / "packages/contracts/schemas").glob("*.json"))
PERSONAS = sorted((ROOT / "services/agents/personas").glob("*.md"))
PROFILE_SRC = sorted(Path(mye_profile.__file__).parent.glob("*.py"))


def _names(node):
    """Property names and enum values anywhere in a JSON schema document."""
    if isinstance(node, dict):
        for k, v in node.items():
            if k == "properties" and isinstance(v, dict):
                yield from v
            if k in ("enum", "const"):
                yield from (x for x in (v if isinstance(v, list) else [v]) if isinstance(x, str))
            if k == "required" and isinstance(v, list):
                yield from (x for x in v if isinstance(x, str))
            yield from _names(v)
    elif isinstance(node, list):
        for x in node:
            yield from _names(x)


def test_guard_sees_files():
    assert len(SCHEMAS) >= 5 and len(PERSONAS) >= 10 and len(PROFILE_SRC) >= 6


@pytest.mark.parametrize("path", SCHEMAS, ids=lambda p: p.name)
def test_schemas_have_no_identity_fields(path):
    bad = [n for n in _names(json.loads(path.read_text())) if RX.search(n)]
    assert not bad, f"{path.name}: identity attribute in {bad}"


@pytest.mark.parametrize("path", PERSONAS, ids=lambda p: p.name)
def test_persona_prompts_only_mention_them_to_forbid(path):
    for n, line in enumerate(path.read_text().splitlines(), 1):
        if RX.search(line):
            assert NEGATION.search(line), f"{path.name}:{n} mentions an identity attribute without forbidding it"


@pytest.mark.parametrize("path", PROFILE_SRC, ids=lambda p: p.name)
def test_profile_code_has_no_identity_identifiers(path):
    tree = ast.parse(path.read_text())
    idents: list[str] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Name):
            idents.append(node.id)
        elif isinstance(node, ast.Attribute):
            idents.append(node.attr)
        elif isinstance(node, ast.arg):
            idents.append(node.arg)
        elif isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef | ast.ClassDef):
            idents.append(node.name)
        elif isinstance(node, ast.keyword) and node.arg:
            idents.append(node.arg)
    bad = [i for i in idents if RX.search(i)]
    assert not bad, f"{path.name}: {bad}"
    if path.name != "sensitivity.py":  # only the filter may spell the words (as patterns and category names)
        strings = [n.value for n in ast.walk(tree) if isinstance(n, ast.Constant) and isinstance(n.value, str)
                   and n.value is not ast.get_docstring(tree)]
        sql = [s for s in strings if re.search(r"CREATE TABLE|INSERT INTO", s)]
        assert not [s for s in sql if RX.search(s)], f"{path.name}: identity column in SQL"
        assert not [s for s in strings if re.fullmatch(WORDS, s.strip(), re.I)], f"{path.name}: field name"


def test_extraction_prompt_and_models_do_not_ask_for_them():
    from mye_profile import extract, models
    assert not RX.search(extract.SYSTEM)
    assert not [f for f in models.ExtractedFact.model_fields if RX.search(f)]
    assert set(models.NodeType.__args__) <= {"Person", "Skill", "Domain", "Role", "Org", "Education", "Place",
                                             "Asset", "Finance", "Constraint", "Goal", "Idea", "Preference",
                                             "Unknown"}
