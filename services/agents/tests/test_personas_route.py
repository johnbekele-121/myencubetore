from __future__ import annotations

import json

from mye_agents.fakes import FakeProvider, fake_engine, offline_scripts
from mye_agents.llm.config import ProviderConfig
from mye_agents.personas import load_all
from mye_agents.router import Router
from mye_agents.server import ServerSettings, _persona_catalog, create_app
from mye_kit.engine import EngineClient, LocalTransport
from starlette.testclient import TestClient

TOKEN = "fake-token-0000000000000000000000000000"  # noqa: S105
BASE = "http://127.0.0.1:4600"
AUTH = {"authorization": f"Bearer {TOKEN}"}
EXPECTED_KEYS = {"id", "name", "initials", "color", "wave", "tier", "owns", "reads", "mandate"}


class _Publisher:
    async def start(self):
        return None

    def publish(self, run_id, type, **payload):
        return {"runId": run_id, "type": type, **payload}

    async def flush(self):
        return None

    async def aclose(self):
        return None


def _router() -> Router:
    cfg = ProviderConfig(
        id="fake",
        protocol="openai",
        base_url="http://fake",
        api_key=None,
        models={"fast": "m", "standard": "m", "deep": "m"},
    )
    return Router(
        [cfg],
        routing={"budget": {"dailyTokensPerUser": 0}, "tiers": {}},
        factory=lambda c: FakeProvider(offline_scripts()),
    )


def _app():
    return create_app(
        settings=ServerSettings(internal_token=TOKEN, fake_llm=True),
        provider_factory=_router,
        publisher=_Publisher(),
        engine_factory=lambda: EngineClient(LocalTransport(fake_engine())),
    )


def test_personas_requires_internal_token():
    with TestClient(_app(), base_url=BASE) as c:
        assert c.get("/v1/personas").status_code == 401
        assert c.get("/v1/personas", headers={"authorization": "Bearer wrong"}).status_code == 401


def test_personas_lists_all_in_wave_then_id_order():
    with TestClient(_app(), base_url=BASE) as c:
        r = c.get("/v1/personas", headers=AUTH)
    assert r.status_code == 200
    body = r.json()
    assert isinstance(body, list)
    ids = [p["id"] for p in body]
    assert len(ids) == 11 and set(ids) == set(load_all())
    assert ids[0] == "intake" and ids[-1] == "ic"
    keys = [(p["wave"], p["id"]) for p in body]
    assert keys == sorted(keys)


def test_personas_entries_have_exactly_the_public_keys():
    with TestClient(_app(), base_url=BASE) as c:
        body = c.get("/v1/personas", headers=AUTH).json()
    for p in body:
        assert set(p) == EXPECTED_KEYS
        assert isinstance(p["owns"], list) and isinstance(p["reads"], list)
        assert isinstance(p["wave"], int)


def test_personas_never_leak_prompt_tools_or_evals():
    with TestClient(_app(), base_url=BASE) as c:
        raw = c.get("/v1/personas", headers=AUTH).text
    assert "## Method" not in raw
    for forbidden in ("tools", "maxToolCalls", "max_tool_calls", "evals", "output", "prompt", "web_search"):
        assert f'"{forbidden}"' not in raw
    for persona in load_all().values():
        first_line = next(line for line in persona.prompt.splitlines() if line.strip())
        assert first_line not in raw
    # the shared prompt suffix is also body text
    assert "## Method" not in json.dumps(json.loads(raw))


def test_catalog_values_come_from_spec_frontmatter():
    by_id = {p["id"]: p for p in _persona_catalog()}
    market = load_all()["market"].spec
    assert by_id["market"]["name"] == market.name
    assert by_id["market"]["initials"] == market.initials
    assert by_id["market"]["owns"] == market.owns
    assert by_id["market"]["mandate"] == market.mandate


def test_catalog_is_cached_between_calls():
    assert _persona_catalog() is _persona_catalog()
