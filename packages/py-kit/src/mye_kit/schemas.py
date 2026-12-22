"""Locate and validate against the JSON Schemas in packages/contracts/schemas.

Lookup order: $MYE_SCHEMAS_DIR, then walk up from this file to the repo root.
Packaged or relocated installs must copy the schemas directory and set MYE_SCHEMAS_DIR.
"""

from __future__ import annotations

import json
import os
from functools import cache
from pathlib import Path
from typing import Any

from jsonschema import Draft202012Validator
from referencing import Registry, Resource

BASE_URI = "https://myencubetore.dev/schemas/"


def schemas_dir() -> Path:
    env = os.environ.get("MYE_SCHEMAS_DIR")
    if env:
        return Path(env)
    for parent in Path(__file__).resolve().parents:
        candidate = parent / "packages" / "contracts" / "schemas"
        if candidate.is_dir():
            return candidate
    raise FileNotFoundError("packages/contracts/schemas not found; set MYE_SCHEMAS_DIR")


@cache
def _registry() -> Registry:
    resources = []
    for path in sorted(schemas_dir().glob("*.schema.json")):
        doc = json.loads(path.read_text())
        resources.append((doc.get("$id", BASE_URI + path.name), Resource.from_contents(doc)))
    return Registry().with_resources(resources)


@cache
def load_schema(name: str) -> dict[str, Any]:
    """name: 'report', 'patch', 'events', 'ui-action', 'graph', 'persona' or 'engine'."""
    return json.loads((schemas_dir() / f"{name}.schema.json").read_text())


def validator(name: str) -> Draft202012Validator:
    return Draft202012Validator(load_schema(name), registry=_registry())


def errors(name: str, payload: Any) -> list[str]:
    """Return human-readable validation errors (empty list = valid)."""
    return [
        f"{'/'.join(str(p) for p in e.absolute_path) or '<root>'}: {e.message}"
        for e in validator(name).iter_errors(payload)
    ]


def def_errors(name: str, def_name: str, payload: Any) -> list[str]:
    """Like `errors`, for one `$defs` entry of a schema file (e.g. chat / ChatTurnForward)."""
    ref = {"$ref": f"{BASE_URI}{name}.schema.json#/$defs/{def_name}"}
    v = Draft202012Validator(ref, registry=_registry())
    paths = [(e.absolute_path, e.message) for e in v.iter_errors(payload)]
    return [f"{'/'.join(str(p) for p in path) or '<root>'}: {msg}" for path, msg in paths]
