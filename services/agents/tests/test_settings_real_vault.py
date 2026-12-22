"""Settings service against the real Vault (file backend, tmp dir): the provider row and its secrets
share one AgentsDb connection, so the vault's own transactions run nested inside settings writes."""

from __future__ import annotations

import pytest
from mye_agents.agents_db import AgentsDb
from mye_agents.llm.config import load_routing
from mye_agents.settings import SettingsService
from mye_agents.vault import MasterKeySource, Vault
from mye_kit.contracts import ProviderWrite
from settings_fakes import provider_body

U = "u1"
KEY = "fake-secret-0000000000000000"
KEY2 = "fake-secret-1111111111111111"
HDR = "fake-header-0000"


def pw(pid="local", **kw) -> ProviderWrite:
    return ProviderWrite.model_validate(provider_body(pid, **kw))


@pytest.fixture(params=["opened", "lazy"])
def setup(request, tmp_path):
    db = AgentsDb(tmp_path / "agents.db")
    vault = Vault(db, MasterKeySource(backend="file", path=tmp_path / "master.key"))
    if request.param == "opened":
        vault.open()
    # "lazy": the vault's first-use key setup runs inside the settings transaction
    return db, vault, SettingsService(db, vault, {}, load_routing())


def test_create_update_retarget_delete(setup):
    _db, vault, svc = setup
    out = svc.upsert_provider(U, pw(apiKey=KEY, headers={"X-Org": HDR}), create=True)
    assert out.providers[0].has_key
    with vault.resolve(U, "provider:local") as v:
        assert str(v) == KEY
    svc.upsert_provider(U, pw(baseUrl="https://new.test/v1", apiKey=KEY2, headers={}), create=False)
    assert vault.names(U) == ["provider:local"]
    with vault.resolve(U, "provider:local") as v:
        assert str(v) == KEY2
    svc.delete_provider(U, "local")
    assert vault.names(U) == [] and svc.load(U).providers == []


def test_override_wipes_stale_secrets(setup):
    _db, vault, svc = setup
    vault.put(U, "provider:local", KEY)
    vault.put(U, "provider:local:header:x-org", HDR)
    out = svc.upsert_provider(U, pw(), create=True)
    assert not out.providers[0].has_key and vault.names(U) == []


def test_failed_vault_write_rolls_back_the_row(setup, monkeypatch):
    _db, vault, svc = setup
    svc.upsert_provider(U, pw(name="before"), create=True)

    def boom(*_a, **_k):
        raise RuntimeError("vault write failed")

    monkeypatch.setattr(vault, "put", boom)
    with pytest.raises(Exception):  # noqa: B017 - any failure must leave the old row intact
        svc.upsert_provider(U, pw(name="after", apiKey=KEY), create=False)
    assert svc.load(U).providers[0].name == "before"
