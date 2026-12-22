from __future__ import annotations

from contextlib import contextmanager

import pytest
from mye_agents.page_cache import PageCache
from mye_agents.search.backends import AnthropicNativeSearch, BraveSearch, OffSearch, TavilySearch
from mye_agents.search.factory import OFF_WARNING, DefaultSearchFactory
from mye_agents.search.fetch import HttpFetcher
from mye_kit.contracts import Settings


def settings(backend="off", src="default", protocol="anthropic", pid="anthropic"):
    route = {"providerId": pid, "model": "m", "fallbacks": []}
    return Settings.model_validate({
        "providers": [{"id": pid, "name": "P", "protocol": protocol, "baseUrl": "https://api.anthropic.com",
                       "hasKey": True, "models": [], "toolMode": "auto"}],
        "tiers": {"fast": route, "standard": route, "deep": route},
        "limits": {}, "search": {"backend": backend, "hasKey": False},
        "source": {"providers": "saved", "tiers": "saved", "limits": "default", "search": src}})


class Store:
    def __init__(self, s):
        self.s = s

    def load(self, user_id):
        return self.s

    def subscribe(self, fn):
        pass


class Vault:
    def __init__(self, names=()):
        self.names = set(names)

    def has(self, user_id, name):
        return name in self.names

    @contextmanager
    def resolve(self, user_id, name):
        yield "key"


def build(tmp_path, s, names):
    f = DefaultSearchFactory(Store(s), Vault(names), PageCache(tmp_path))
    search, fetcher, name = f.build("u")
    return f, search, fetcher, name


@pytest.mark.parametrize(("backend", "src", "names", "cls", "label"), [
    ("native", "saved", {"provider:anthropic", "search:key"}, AnthropicNativeSearch, "native"),
    ("off", "default", {"provider:anthropic"}, AnthropicNativeSearch, "native"),  # unset -> autodetect
    ("native", "saved", {"search:key"}, OffSearch, "off"),  # key vendor unknown under native: never used
    ("tavily", "saved", {"provider:anthropic", "search:key"}, TavilySearch, "tavily"),
    ("brave", "saved", {"search:key"}, BraveSearch, "brave"),
    ("brave", "saved", set(), OffSearch, "off"),
    ("off", "saved", {"provider:anthropic", "search:key"}, OffSearch, "off"),
    ("native", "saved", set(), OffSearch, "off"),
])
def test_order(tmp_path, backend, src, names, cls, label):
    f, search, fetcher, name = build(tmp_path, settings(backend, src), names)
    assert isinstance(search, cls) and name == label and isinstance(fetcher, HttpFetcher)
    assert (f.startup_warning("u") == OFF_WARNING) == (label == "off")


def test_openai_provider_has_no_native(tmp_path):
    _, search, _, name = build(tmp_path, settings("native", "saved", "openai", "oa"), {"provider:oa"})
    assert name == "off" and isinstance(search, OffSearch)


def test_warning_text(tmp_path):
    f, *_ = build(tmp_path, settings("off", "saved"), set())
    assert f.startup_warning("u") == (
        "web search is off: research findings will be estimates; add a search key in settings")


async def test_web_search_tool_note_and_fetch_error(tmp_path):
    from mye_agents.fakes import FakeGraph, FakeReports, fake_engine
    from mye_agents.search.errors import FetchError
    from mye_agents.tools.registry import ToolContext, ToolError, run_tool
    from mye_kit.engine import EngineClient, LocalTransport
    from mye_kit.events import LocalBus

    class Bad:
        async def fetch(self, url):
            raise FetchError("blocked: host resolves to a non-public address")

    ctx = ToolContext(run_id="r", idea_id="i", user_id="u", persona_id="market", base_version=1,
                      publisher=LocalBus(tmp_path), engine=EngineClient(LocalTransport(fake_engine())),
                      search=OffSearch(), fetcher=Bad(), reports=FakeReports({"sources": []}),
                      graph=FakeGraph())
    out = await run_tool("web_search", ctx, {"query": "x"}, ["web_search", "fetch_source"])
    assert out["results"] == [] and "off" in out["note"]
    with pytest.raises(ToolError, match="fetch failed: blocked"):
        await run_tool("fetch_source", ctx, {"url": "https://a.test/"}, ["web_search", "fetch_source"])


def test_env_anthropic_key_enables_native_search(tmp_path):
    """Nothing saved, only ANTHROPIC_API_KEY in the environment: native search still works."""
    from mye_agents.llm.config import ProviderConfig, Secret

    class EnvStore(Store):
        def provider_configs(self, user_id):
            return [ProviderConfig(id="anthropic", protocol="anthropic", base_url="https://api.anthropic.com",
                                   api_key=Secret("sk-test-0000000000000000"), models={"deep": "m"})]

    store = EnvStore(settings(backend="off", src="default"))
    f = DefaultSearchFactory(store, Vault(set()), PageCache(tmp_path))
    search, _fetcher, name = f.build("u")
    assert name == "native" and isinstance(search, AnthropicNativeSearch)
    assert f.startup_warning("u") is None


def test_env_provider_without_key_stays_off(tmp_path):
    from mye_agents.llm.config import ProviderConfig

    class EnvStore(Store):
        def provider_configs(self, user_id):
            return [ProviderConfig(id="anthropic", protocol="anthropic", base_url="https://api.anthropic.com",
                                   api_key=None, models={"deep": "m"})]

    store = EnvStore(settings(backend="off", src="default"))
    f = DefaultSearchFactory(store, Vault(set()), PageCache(tmp_path))
    assert f.build("u")[2] == "off"


# ---- review fix round --------------------------------------------------------------------------

def test_one_shared_fetcher_across_builds(tmp_path):
    f = DefaultSearchFactory(Store(settings("off", "saved")), Vault(), PageCache(tmp_path))
    assert f.build("u")[1] is f.build("u")[1]


@pytest.mark.parametrize("src", ["saved", "default"])
def test_stored_key_is_never_sent_to_a_guessed_vendor(tmp_path, src):
    # a tavily key saved earlier, setting now says native, but the provider is not anthropic
    s = settings("native", src, "openai", "oa")
    _, search, _, name = build(tmp_path, s, {"search:key", "provider:oa"})
    assert name == "off" and isinstance(search, OffSearch)


def test_native_gets_provider_headers_and_budget_hooks(tmp_path):
    import asyncio

    import httpx
    from mye_agents.llm.config import ProviderConfig, Secret
    from mye_agents.router import BudgetExceeded

    class EnvStore(Store):
        def provider_configs(self, user_id):
            return [ProviderConfig(id="anthropic", protocol="anthropic", base_url="https://api.anthropic.com/v1",
                                   api_key=Secret("sk-test-0000000000000000"), models={"deep": "m"},
                                   headers={"x-gw": "1"})]

    class B:
        def __init__(self):
            self.used, self.deny = [], False

        def check(self, user_id):
            if self.deny:
                raise BudgetExceeded("daily token budget of 1 reached")

        def record(self, user_id, tokens):
            self.used.append((user_id, tokens))

    seen = []

    def h(req):
        seen.append(req)
        return httpx.Response(200, json={"content": [], "usage": {"input_tokens": 5, "output_tokens": 7}})
    b = B()
    f = DefaultSearchFactory(EnvStore(settings("off", "default")), Vault(), PageCache(tmp_path),
                             httpx.AsyncClient(transport=httpx.MockTransport(h)), budget=b)
    search, _, name = f.build("u")
    assert name == "native"
    asyncio.run(search.search("q", 3))
    assert str(seen[0].url) == "https://api.anthropic.com/v1/messages" and seen[0].headers["x-gw"] == "1"
    assert b.used == [("u", 12)]
    b.deny = True
    with pytest.raises(BudgetExceeded):
        asyncio.run(f.build("u")[0].search("q", 3))
    assert len(seen) == 1


def test_native_failure_is_remembered_across_builds(tmp_path):
    import asyncio

    import httpx
    store = Store(settings("native", "saved"))
    calls = []

    def h(req):
        calls.append(req)
        return httpx.Response(404)
    f = DefaultSearchFactory(store, Vault({"provider:anthropic"}), PageCache(tmp_path),
                             httpx.AsyncClient(transport=httpx.MockTransport(h)))
    assert asyncio.run(f.build("u")[0].search("q", 3)) == []
    assert asyncio.run(f.build("u")[0].search("q", 3)) == []
    assert len(calls) == 1


def test_router_budget_shares_the_router_counter():
    from mye_agents.router import BudgetExceeded, Router
    from mye_agents.search.factory import RouterBudget

    router = Router([], routing={"budget": {"dailyTokensPerUser": 100}})
    rb = RouterBudget(lambda: router)
    rb.check("u")
    rb.record("u", 60)
    rb.check("u")
    rb.record("u", 40)
    with pytest.raises(BudgetExceeded):
        rb.check("u")
    assert router._budget.used("u") == 100
    rb.check("other")
