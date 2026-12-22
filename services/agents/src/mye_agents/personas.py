"""Load persona specs from personas/<id>.md (YAML frontmatter + prompt body) and validate them.

personas/_shared.md is appended to every prompt. Set $MYE_PERSONAS_DIR when bundled.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from functools import cache
from pathlib import Path

import yaml
from mye_kit import schemas
from mye_kit.contracts import PERSONA_IDS, PersonaSpec

from . import SERVICE_ROOT


class PersonaError(ValueError):
    pass


@dataclass(frozen=True)
class Persona:
    spec: PersonaSpec
    prompt: str

    @property
    def id(self) -> str:
        return self.spec.id


def personas_dir() -> Path:
    return Path(os.environ.get("MYE_PERSONAS_DIR", SERVICE_ROOT / "personas"))


def parse(text: str, source: str = "<string>") -> tuple[dict, str]:
    if not text.startswith("---\n"):
        raise PersonaError(f"{source}: missing YAML frontmatter")
    _, front, body = text.split("---\n", 2)
    meta = yaml.safe_load(front) or {}
    if errs := schemas.errors("persona", meta):
        raise PersonaError(f"{source}: " + "; ".join(errs))
    return meta, body.strip()


@cache
def load_all() -> dict[str, Persona]:
    root = personas_dir()
    shared = (root / "_shared.md").read_text().strip()
    out: dict[str, Persona] = {}
    for path in sorted(root.glob("*.md")):
        if path.name.startswith("_"):
            continue
        meta, body = parse(path.read_text(), path.name)
        if meta["id"] != path.stem:
            raise PersonaError(f"{path.name}: id {meta['id']!r} must match filename")
        out[meta["id"]] = Persona(PersonaSpec.model_validate(meta), f"{body}\n\n{shared}")
    missing = set(PERSONA_IDS) - set(out)
    if missing:
        raise PersonaError(f"missing persona specs: {sorted(missing)}")
    return out


def get(persona_id: str) -> Persona:
    try:
        return load_all()[persona_id]
    except KeyError:
        raise PersonaError(f"unknown persona {persona_id!r}") from None


def waves() -> dict[int, list[str]]:
    plan: dict[int, list[str]] = {}
    for p in load_all().values():
        plan.setdefault(p.spec.wave, []).append(p.id)
    return {w: sorted(ids) for w, ids in sorted(plan.items())}
