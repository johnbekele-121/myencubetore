from __future__ import annotations

import logging

import pytest
from mye_agents.llm.provider import AuthError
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


def test_saved_merges_with_env_and_wins_on_id_clash():
    svc = make_service(env=ENV_A)
    svc.upsert_provider(U, pw(), create=True)
    s = svc.load(U)
    assert s.source.providers == "saved"
    assert {(p.id, p.origin) for p in s.providers} == {("local", "saved"), ("anthropic", "env")}
    assert {c.id for c in svc.provider_configs(U)} == {"local", "anthropic"}
    assert s.tiers.standard.provider_id == "local" or s.tiers.standard.provider_id == "anthropic"
    svc.upsert_provider(U, pw("anthropic", baseUrl="http://localhost:9/v1"))  # saved override of an env id
    s = svc.load(U)
    ant = [p for p in s.providers if p.id == "anthropic"]
    assert len(ant) == 1 and ant[0].origin == "saved" and ant[0].base_url == "http://localhost:9/v1"
    assert not ant[0].has_key  # the override does not inherit the env key
    cfg = next(c for c in svc.provider_configs(U) if c.id == "anthropic")
    assert cfg.base_url == "http://localhost:9/v1" and cfg.api_key is None
    svc.delete_provider(U, "anthropic")  # removes the override; the env provider shows again
    back = next(p for p in svc.load(U).providers if p.id == "anthropic")
    assert back.origin == "env" and back.has_key
    svc.delete_provider(U, "local")
    assert svc.load(U).source.providers == "env"


def test_env_provider_is_read_only():
    svc = make_service(env=ENV_A)
    with pytest.raises(SettingsError) as e:
        svc.delete_provider(U, "anthropic")
    assert e.value.status == 409 and e.value.messages[0] == "provider comes from the environment"
    svc.upsert_provider(U, pw("anthropic"), create=False)  # PUT over an env id creates a saved override


def test_tiers_validated_against_merged_set_and_delete_conflict():
    svc = make_service(env=ENV_A)
    svc.upsert_provider(U, pw("aa"), create=True)
    svc.set_tiers(U, tier_map(("anthropic", "m", [("aa", "m")]), ("aa", "m", []), ("aa", "m", [])))
    with pytest.raises(SettingsError) as e:
        svc.delete_provider(U, "aa")
    assert e.value.status == 409 and "standard" in e.value.messages[0] and "deep" in e.value.messages[0]
    assert "fast" in e.value.messages[0]  # reached through a fallback
    assert [p.id for p in svc.load(U).providers if p.origin == "saved"] == ["aa"]
    with pytest.raises(SettingsError) as e:
        svc.set_tiers(U, tier_map(("none", "none", []), ("aa", "m", []), ("aa", "m", [])))
    assert e.value.status == 422


def test_reserved_id_none():
    with pytest.raises(SettingsError) as e:
        make_service().upsert_provider(U, pw("none"), create=True)
    assert e.value.status == 422


def test_retarget_requires_new_key_and_headers():
    vault = FakeVault()
    svc = make_service(vault=vault)
    svc.upsert_provider(U, pw(apiKey=KEY, headers={"X-Org": HDR}), create=True)
    for kw in ({"baseUrl": "https://attacker.test/v1"}, {"protocol": "anthropic"}):
        with pytest.raises(SettingsError) as e:
            svc.upsert_provider(U, pw(**kw), create=False)
        assert e.value.status == 422 and e.value.messages == [
            "re-enter the API key when changing the URL or protocol"]
    assert svc.load(U).providers[0].base_url == "http://localhost:11434/v1"
    with pytest.raises(SettingsError) as e:  # key re-entered, but the old secret header would follow along
        svc.upsert_provider(U, pw(baseUrl="https://new.test/v1", apiKey=KEY), create=False)
    assert e.value.status == 422 and "header" in e.value.messages[0]
    svc.upsert_provider(U, pw(baseUrl="https://new.test/v1", apiKey=KEY, headers={}), create=False)
    assert vault.names(U) == ["provider:local"]
    # same URL: the stored key is kept without re-entering it
    svc.upsert_provider(U, pw(baseUrl="https://new.test/v1", name="x"), create=False)
    assert vault.d[(U, "provider:local")] == KEY


def test_retarget_without_stored_secrets_is_allowed():
    svc = make_service()
    svc.upsert_provider(U, pw(), create=True)
    svc.upsert_provider(U, pw(baseUrl="http://localhost:1234/v1"), create=False)


@pytest.mark.parametrize("url", [
    "https://169.254.169.254/latest", "https://169.254.1.1/v1", "https://[fe80::1]/v1",
    "https://100.100.100.200/v1", "https://[fd00:ec2::254]/v1", "https://[::ffff:169.254.169.254]/v1",
    "https://2852039166/v1", "https://metadata.google.internal/v1",
])
def test_metadata_and_link_local_blocked(url):
    with pytest.raises(SettingsError) as e:
        make_service().upsert_provider(U, pw(baseUrl=url))
    assert e.value.status == 422


@pytest.mark.parametrize("url", ["http://localhost:11434/v1", "https://192.168.1.5/v1", "https://10.0.0.2/v1"])
def test_localhost_and_private_lan_allowed(url):
    make_service().upsert_provider(U, pw(baseUrl=url))


def test_put_over_stale_secrets_does_not_inherit():
    vault = FakeVault()
    vault.put(U, "provider:local", KEY)  # orphan from an earlier provider with this id
    vault.put(U, "provider:local:header:x-org", HDR)
    svc = make_service(vault=vault)
    out = svc.upsert_provider(U, pw(), create=True)
    assert not out.providers[0].has_key and vault.names(U) == []


def test_corrupt_saved_sections_fall_back(caplog):
    svc = make_service()
    svc._save(U, "limits", {"maxRuns": 99})
    svc._save(U, "tiers", {"fast": 1})
    svc._save(U, "providers", [{"id": "x"}])
    svc._db.execute("INSERT INTO settings VALUES (?,?,?,?)", (U, "search", "{not json", "t"))
    s = svc.load(U)
    assert s.providers == [] and s.source.limits == "default" and s.source.tiers == "default"
    assert s.source.search == "default"


def test_max_concurrency_precedence():
    svc = make_service()
    assert svc.configured_max_concurrency(U) is None
    svc = make_service(env={"MYE_MAX_CONCURRENCY": "4"})
    assert svc.configured_max_concurrency(U) == 4 and svc.load(U).limits.max_concurrency == 4
    svc.set_limits(U, Limits(max_concurrency=7))
    assert svc.configured_max_concurrency(U) == 7 and svc.load(U).limits.max_concurrency == 7
    only_runs = make_service(env={"MYE_MAX_RUNS": "3"})
    assert only_runs.configured_max_concurrency(U) is None


def test_set_limits_replaces_whole_object():
    svc = make_service()
    svc.set_limits(U, Limits(max_concurrency=9, max_runs=4))
    out = svc.set_limits(U, Limits.model_validate({"maxRuns": 3}))
    assert (out.limits.max_concurrency, out.limits.max_runs) == (5, 3)  # unset fields back to defaults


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


def test_delete_removes_all_secrets_after_commit():
    vault = FakeVault()
    svc = make_service(vault=vault)
    svc.upsert_provider(U, pw("aa", apiKey=KEY, headers={"X-A": "1"}), create=True)
    svc.upsert_provider(U, pw("bb", apiKey=KEY), create=True)
    svc.delete_provider(U, "aa")
    assert vault.names(U) == ["provider:bb"]
    with pytest.raises(SettingsError) as e:
        svc.delete_provider(U, "aa")
    assert e.value.status == 404


def test_delete_commits_db_before_vault():
    class Boom(FakeVault):
        armed = False

        def delete_prefix(self, user_id, prefix):
            if self.armed:
                raise RuntimeError("vault down")
            return super().delete_prefix(user_id, prefix)

    vault = Boom()
    svc = make_service(vault=vault)
    svc.upsert_provider(U, pw("aa", apiKey=KEY), create=True)
    vault.armed = True
    assert svc.delete_provider(U, "aa").providers == []  # row gone even though the vault failed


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
    with pytest.raises(AuthError, match="no API key saved for provider local"):
        cfg.api_key.reveal()


def test_lazy_headers_resolve_per_read():
    vault = FakeVault()
    svc = make_service(vault=vault)
    svc.upsert_provider(U, pw(headers={"X-Org": HDR}))
    cfg = svc.provider_configs(U)[0]
    assert dict(cfg.headers) == {"X-Org": HDR} and HDR not in repr(cfg)


def test_service_is_a_settings_store():
    assert isinstance(make_service(), SettingsService)


@pytest.mark.parametrize("url", [
    "http://127.0.0.1:4500/v1", "http://localhost:4600/v1", "http://[::1]:4500/", "https://0.0.0.0:4600/v1",
])
def test_app_own_ports_on_loopback_refused(url):
    with pytest.raises(SettingsError) as e:
        make_service().upsert_provider(U, pw(baseUrl=url))
    assert e.value.status == 422 and "4500" in e.value.messages[0]


def test_other_loopback_ports_still_allowed():
    make_service().upsert_provider(U, pw(baseUrl="http://127.0.0.1:11434/v1"))


async def test_resolved_destination_checks():
    from mye_agents.settings.service import check_destination_resolved

    def resolver(*addrs):
        async def r(host, port):
            return list(addrs)
        return r

    for bad in ("169.254.169.254", "fd00:ec2::254", "100.100.100.200", "::ffff:169.254.169.254", "fe80::1"):
        with pytest.raises(SettingsError):
            await check_destination_resolved("https://llm.example.test/v1", resolver("203.0.113.7", bad))
    with pytest.raises(SettingsError):  # name that points at this app's own listener
        await check_destination_resolved("http://sneaky.example.test:4500/v1", resolver("127.0.0.1"))
    # local models and private LAN stay allowed, also by name
    await check_destination_resolved("http://ollama.example.test:11434/v1", resolver("127.0.0.1"))
    await check_destination_resolved("https://nas.example.test/v1", resolver("192.168.1.5"))

    async def boom(host, port):
        raise OSError("no dns")
    await check_destination_resolved("https://nx.example.test/v1", boom)


async def test_test_connection_refuses_name_resolving_to_metadata():
    from settings_fakes import make_service as ms

    async def meta(host, port):
        return ["169.254.169.254"]

    svc = ms(resolver=meta)
    svc.upsert_provider(U, pw("prov", baseUrl="https://rebind.example.test/v1"))
    with pytest.raises(SettingsError) as e:
        await svc.test_provider(U, "prov")
    assert e.value.status == 422
