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
    ("native", "saved", {"search:key"}, BraveSearch, "brave"),  # no anthropic key: falls to search key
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
