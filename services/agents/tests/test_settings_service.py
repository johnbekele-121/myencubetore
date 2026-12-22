from __future__ import annotations

import logging

import pytest
from mye_agents.settings import SettingsError, SettingsService, VaultSecret
from mye_kit.contracts import Limits, ProviderWrite, SearchWrite, TierMap
from settings_fakes import HDR, KEY, FakeVault, make_service, provider_body

U = "u1"
ENV_A = {"ANTHROPIC_API_KEY": "sk-ant-envkey-000000000"}


def pw(pid="local", **kw) -> ProviderWrite:
    return ProviderWrite.model_validate(provider_body(pid, **kw))


def tier_map(*routes):
    return TierMap.model_validate({
        t: {"providerId": p, "model": m, "fallbacks": [{"providerId": fp, "model": fm} for fp, fm in fb]}
        for t, (p, m, fb) in zip(("fast", "standard", "deep"), routes, strict=True)})


def test_defaults_when_nothing_configured():
    s = make_service().load(U)
    assert s.providers == []
    assert s.source.providers == s.source.tiers == s.source.limits == s.source.search == "default"
    assert s.limits.daily_token_budget == 2_000_000


def test_env_only_autodetect_works_with_nothing_saved():
    svc = make_service(env=ENV_A)
    s = svc.load(U)
    assert s.source.providers == "env" and s.source.tiers == "default"
    assert [p.id for p in s.providers] == ["anthropic"] and s.providers[0].has_key
    assert s.tiers.standard.provider_id == "anthropic" and s.tiers.standard.model == "claude-sonnet-5-5"
    assert [c.id for c in svc.provider_configs(U)] == ["anthropic"]
    # default prices from routing.yaml are shown
    assert any(m.price_in == 3.0 for m in s.providers[0].models)
    assert "envkey" not in s.model_dump_json()


def test_saved_overrides_env():
    svc = make_service(env=ENV_A)
    svc.upsert_provider(U, pw(), create=True)
    s = svc.load(U)
    assert s.source.providers == "saved" and [p.id for p in s.providers] == ["local"]
    assert [c.id for c in svc.provider_configs(U)] == ["local"]
    svc.delete_provider(U, "local")
    assert svc.load(U).source.providers == "env"  # empty saved list falls back to env


def test_limits_precedence():
    svc = make_service(env={"MYE_MAX_RUNS": "3"})
    assert svc.load(U).source.limits == "env" and svc.load(U).limits.max_runs == 3
    svc.set_limits(U, Limits(max_runs=4, max_concurrency=7, daily_token_budget=5))
    s = svc.load(U)
    assert s.source.limits == "saved" and (s.limits.max_runs, s.limits.max_concurrency) == (4, 7)


def test_key_never_in_read_payload_or_logs(caplog):
    caplog.set_level(logging.DEBUG)
    vault = FakeVault()
    svc = make_service(vault=vault)
    out = svc.upsert_provider(U, pw(apiKey=KEY, headers={"X-Org": HDR}), create=True)
    p = out.providers[0]
    assert p.has_key and p.key_last4 == KEY[-4:] and p.headers == ["X-Org"]
    blob = out.model_dump_json() + str(out.dump())
    assert KEY not in blob and HDR not in blob
    assert KEY not in caplog.text and HDR not in caplog.text
    assert vault.d[(U, "provider:local")] == KEY
    assert vault.d[(U, "provider:local:header:x-org")] == HDR
    # nothing secret in the db either
    rows = svc._db.execute("SELECT json FROM settings")
    assert KEY not in str(rows) and HDR not in str(rows)


def test_update_without_key_keeps_it_and_header_replacement_deletes_stale():
    vault = FakeVault()
    svc = make_service(vault=vault)
    svc.upsert_provider(U, pw(apiKey=KEY, headers={"A": "1", "B": "2"}), create=True)
    svc.upsert_provider(U, pw(name="Renamed", headers={"B": "3"}), create=False)
    assert vault.d[(U, "provider:local")] == KEY
    assert vault.names(U) == ["provider:local", "provider:local:header:b"]
    assert vault.d[(U, "provider:local:header:b")] == "3"
    assert svc.load(U).providers[0].name == "Renamed"


def test_delete_removes_all_secrets_and_prunes_tiers():
    vault = FakeVault()
    svc = make_service(vault=vault)
    svc.upsert_provider(U, pw("aa", apiKey=KEY, headers={"X-A": "1"}), create=True)
    svc.upsert_provider(U, pw("bb", apiKey=KEY), create=True)
    svc.set_tiers(U, tier_map(
        ("aa", "m1", [("bb", "m2")]), ("aa", "m1", [("bb", "m3")]), ("bb", "m2", [("aa", "m1")])))
    svc.delete_provider(U, "aa")
    assert vault.names(U) == ["provider:bb"]
    t = svc.load(U).tiers
    assert t.fast.provider_id == "bb" and t.fast.model == "m2" and t.fast.fallbacks == []
    assert svc.load(U).source.tiers == "saved" and svc.load(U).tiers.standard.model == "m3"
    svc.set_tiers(U, tier_map(("bb", "m", []), ("bb", "m", []), ("bb", "m", [])))
    svc.upsert_provider(U, pw("cc"), create=True)
    svc.delete_provider(U, "bb")  # no route left for any tier: saved map discarded
    assert svc.load(U).source.tiers == "default"
    with pytest.raises(SettingsError) as e:
        svc.delete_provider(U, "aa")
    assert e.value.status == 404


@pytest.mark.parametrize("url", [
    "http://example.com/v1", "ftp://x.test", "https://user:pw@x.test/v1", "https://x.test/v1?k=1",
    "http://localhost.evil.com/v1", "https:///nohost",
])
def test_base_url_validation_rejects(url):
    body = ProviderWrite.model_construct(
        id="zz", name="n", protocol="openai", base_url=url, api_key=None, headers=None, models=None,
        tool_mode=None)
    with pytest.raises(SettingsError) as e:
        make_service().upsert_provider(U, body)
    assert e.value.status == 422


@pytest.mark.parametrize("url", ["https://api.x.test/v1/", "http://127.0.0.1:8080/v1", "http://localhost/v1"])
def test_base_url_validation_accepts(url):
    out = make_service().upsert_provider(U, pw(baseUrl=url))
    assert not out.providers[0].base_url.endswith("/")


def test_ipv6_loopback_accepted():
    body = ProviderWrite.model_construct(
        id="zz", name="n", protocol="openai", base_url="http://[::1]:8080/v1", api_key=None, headers=None,
        models=None, tool_mode=None)
    assert make_service().upsert_provider(U, body).providers[0].id == "zz"


def test_forbidden_and_bad_headers():
    svc = make_service()
    for h in ({"Host": "x"}, {"Content-Length": "1"}, {"Transfer-Encoding": "chunked"}):
        with pytest.raises(SettingsError):
            svc.upsert_provider(U, pw(headers=h))
    with pytest.raises(ValueError):  # contract-level
        pw(headers={"X-A": "line\nbreak"})


def test_max_providers_and_conflicts():
    svc = make_service()
    for i in range(10):
        svc.upsert_provider(U, pw(f"p{i}0"), create=True)
    with pytest.raises(SettingsError) as e:
        svc.upsert_provider(U, pw("extra"), create=True)
    assert e.value.status == 422
    with pytest.raises(SettingsError) as e:
        svc.upsert_provider(U, pw("p00"), create=True)
    assert e.value.status == 409
    with pytest.raises(SettingsError) as e:
        svc.upsert_provider(U, pw("nope"), create=False)
    assert e.value.status == 404


def test_tier_route_to_unknown_provider_is_422():
    svc = make_service()
    svc.upsert_provider(U, pw("aa"))
    with pytest.raises(SettingsError) as e:
        svc.set_tiers(U, tier_map(("aa", "m", []), ("aa", "m", [("ghost", "m")]), ("aa", "m", [])))
    assert e.value.status == 422 and "ghost" in e.value.messages[0]


def test_search_key_needs_backend_key_and_is_not_echoed():
    vault = FakeVault()
    svc = make_service(vault=vault)
    with pytest.raises(SettingsError):
        svc.set_search(U, SearchWrite(backend="brave"))
    out = svc.set_search(U, SearchWrite(backend="brave", api_key=KEY))
    assert out.search.has_key and out.search.key_last4 == KEY[-4:] and KEY not in out.model_dump_json()
    assert vault.d[(U, "search:key")] == KEY
    assert svc.set_search(U, SearchWrite(backend="off")).search.backend == "off"


def test_subscribe_and_unsubscribe():
    svc = make_service()
    seen: list[str] = []
    off = svc.subscribe(seen.append)
    svc.set_limits(U, Limits())
    off()
    svc.set_limits(U, Limits())
    assert seen == [U]


def test_subscriber_exception_does_not_break_write():
    svc = make_service()

    def boom(_):
        raise RuntimeError("x")

    svc.subscribe(boom)
    svc.set_limits(U, Limits())


def test_vault_secret_is_lazy_and_short_hint_absent():
    vault = FakeVault()
    svc = make_service(vault=vault)
    out = svc.upsert_provider(U, pw(apiKey="short-key-1"), create=True)  # 11 chars: no hint
    assert out.providers[0].has_key and out.providers[0].key_last4 is None
    vault.put(U, "provider:local", KEY)
    cfg = svc.provider_configs(U)[0]
    assert isinstance(cfg.api_key, VaultSecret) and KEY not in repr(cfg)
    assert cfg.api_key.reveal() == KEY
    vault.put(U, "provider:local", "rotated-key-000000000")  # picked up without rebuilding anything
    assert cfg.api_key.reveal() == "rotated-key-000000000"
    vault.delete(U, "provider:local")
    assert cfg.api_key.reveal() == ""


def test_lazy_headers_resolve_per_read():
    vault = FakeVault()
    svc = make_service(vault=vault)
    svc.upsert_provider(U, pw(headers={"X-Org": HDR}))
    cfg = svc.provider_configs(U)[0]
    assert dict(cfg.headers) == {"X-Org": HDR} and HDR not in repr(cfg)


def test_service_is_a_settings_store():
    assert isinstance(make_service(), SettingsService)
