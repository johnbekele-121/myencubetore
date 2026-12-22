from __future__ import annotations

import base64
import logging
import os
import stat

import keyring
import keyring.errors
import pytest
from mye_agents.agents_db import AgentsDb
from mye_agents.vault import MasterKey, MasterKeySource, Vault, VaultError
from mye_kit.redact import redact

KEY = "sk-test-0000000000000000"


@pytest.fixture
def db():
    d = AgentsDb(":memory:")
    yield d
    d.close()


@pytest.fixture
def key_path(tmp_path):
    return tmp_path / "keys" / "master.key"


@pytest.fixture
def vault(db, key_path):
    return Vault(db, MasterKeySource(backend="file", path=key_path))


def test_round_trip_and_last4(vault):
    assert vault.put("u1", "provider:anthropic", KEY) == "0000"
    assert vault.has("u1", "provider:anthropic")
    assert vault.last4("u1", "provider:anthropic") == "0000"
    with vault.resolve("u1", "provider:anthropic") as k:
        assert k == KEY
    assert vault.names("u1") == ["provider:anthropic"]
    vault.delete("u1", "provider:anthropic")
    assert not vault.has("u1", "provider:anthropic")
    assert vault.last4("u1", "provider:anthropic") is None


def test_short_secret_masks_last4_and_upsert(vault):
    assert vault.put("u1", "a", "abc") == ""
    assert vault.put("u1", "b", "abcdefghijk") == ""  # under 12 chars: no hint
    assert vault.put("u1", "a", KEY) == "0000"
    with vault.resolve("u1", "a") as k:
        assert k == KEY


def test_blob_is_not_plaintext(vault, db):
    vault.put("u1", "a", KEY)
    blob = bytes(db.execute("SELECT blob FROM secrets")[0][0])
    assert KEY.encode() not in blob
    assert len(blob) == 12 + len(KEY) + 16


def test_put_validation(vault):
    for bad in ("", "UPPER", "has space", "x" * 129):
        with pytest.raises(VaultError):
            vault.put("u1", bad, KEY)
    for bad in ("", "x" * 4097):
        with pytest.raises(VaultError):
            vault.put("u1", "ok", bad)


def test_missing_raises_keyerror(vault):
    with pytest.raises(KeyError), vault.resolve("u1", "nope"):
        pass


def test_wrong_aad_fails(vault, db):
    vault.put("u1", "a", KEY)
    db.execute(
        "INSERT INTO secrets SELECT 'u2', name, blob, last4, updated_at FROM secrets WHERE user_id='u1'"
    )
    db.execute(
        "INSERT INTO secrets SELECT 'u1', 'b', blob, last4, updated_at "
        "FROM secrets WHERE name='a' AND user_id='u1'"
    )
    for user, name in (("u2", "a"), ("u1", "b")):
        with pytest.raises(VaultError, match=f"cannot decrypt secret {name}"), vault.resolve(user, name):
            pass


def test_tampered_blob_fails(vault, db):
    vault.put("u1", "a", KEY)
    blob = bytearray(bytes(db.execute("SELECT blob FROM secrets")[0][0]))
    blob[-1] ^= 1
    db.execute("UPDATE secrets SET blob=?", (bytes(blob),))
    with pytest.raises(VaultError, match="cannot decrypt secret a") as ei, vault.resolve("u1", "a"):
        pass
    assert KEY not in str(ei.value)


def test_rotated_master_key_fails(db, tmp_path):
    Vault(db, MasterKeySource(backend="file", path=tmp_path / "k1")).put("u1", "a", KEY)
    other = Vault(db, MasterKeySource(backend="file", path=tmp_path / "k2"))
    with pytest.raises(VaultError), other.resolve("u1", "a"):
        pass


def test_file_created_0600_in_0700_dir(vault, key_path):
    assert stat.S_IMODE(key_path.stat().st_mode) == 0o600
    assert stat.S_IMODE(key_path.parent.stat().st_mode) == 0o700
    assert key_path.stat().st_size == 32


def test_file_key_is_stable_across_instances(db, key_path):
    Vault(db, MasterKeySource(backend="file", path=key_path)).put("u1", "a", KEY)
    with Vault(db, MasterKeySource(backend="file", path=key_path)).resolve("u1", "a") as k:
        assert k == KEY


def test_refuses_loose_permissions(db, key_path):
    key_path.parent.mkdir(mode=0o700)
    key_path.write_bytes(os.urandom(32))
    key_path.chmod(0o644)
    with pytest.raises(VaultError, match="chmod 600"):
        Vault(db, MasterKeySource(backend="file", path=key_path))


def test_refuses_wrong_length(db, key_path):
    key_path.parent.mkdir(mode=0o700)
    key_path.write_bytes(b"short")
    key_path.chmod(0o600)
    with pytest.raises(VaultError, match="wrong length"):
        Vault(db, MasterKeySource(backend="file", path=key_path))


@pytest.fixture
def fake_keyring(monkeypatch):
    store: dict[tuple[str, str], str] = {}
    monkeypatch.setattr(keyring, "get_password", lambda s, u: store.get((s, u)))
    monkeypatch.setattr(keyring, "set_password", lambda s, u, p: store.__setitem__((s, u), p))
    return store


def test_keyring_used_when_available(db, key_path, fake_keyring):
    src = MasterKeySource(backend="auto", path=key_path)
    v = Vault(db, src)
    assert src.used == "keyring"
    assert not key_path.exists()
    raw = base64.b64decode(fake_keyring[("myencubetore", "master-key")])
    assert len(raw) == 32
    v.put("u1", "a", KEY)
    # a second vault reads the same keyring entry
    with Vault(db, MasterKeySource(backend="keyring", path=key_path)).resolve("u1", "a") as k:
        assert k == KEY


def test_fallback_to_file_on_no_keyring(db, key_path, monkeypatch):
    def boom(*_a):
        raise keyring.errors.NoKeyringError("none")

    monkeypatch.setattr(keyring, "get_password", boom)
    src = MasterKeySource(backend="auto", path=key_path)
    Vault(db, src)
    assert src.used == "file"
    assert key_path.exists()


def test_forced_keyring_without_backend_errors(db, key_path, monkeypatch):
    def boom(*_a):
        raise keyring.errors.NoKeyringError("none")

    monkeypatch.setattr(keyring, "get_password", boom)
    with pytest.raises(VaultError):
        Vault(db, MasterKeySource(backend="keyring", path=key_path))


def test_env_forces_file_backend(db, key_path, monkeypatch):
    monkeypatch.setenv("MYE_VAULT_BACKEND", "file")
    monkeypatch.setenv("MYE_MASTER_KEY_PATH", str(key_path))
    src = MasterKeySource()
    Vault(db, src)
    assert src.used == "file" and key_path.exists()


def test_repr_has_no_key_bytes(vault, key_path):
    raw = key_path.read_bytes()
    mk = MasterKey(raw)
    for text in (repr(vault), str(vault), repr(mk), str(mk), repr(vault._key)):
        assert raw not in text.encode()
        assert base64.b64encode(raw).decode() not in text
        assert raw.hex() not in text
    assert "redacted" in repr(mk)


def test_plaintext_not_in_logs(vault, caplog):
    with caplog.at_level(logging.DEBUG):
        vault.put("u1", "a", KEY)
        with vault.resolve("u1", "a"):
            pass
    assert KEY not in caplog.text


def test_resolve_registers_secret_for_redaction(vault):
    secret = "sk-test-1111111111111111"  # noqa: S105
    vault.put("u1", "b", secret)
    with vault.resolve("u1", "b") as k:
        assert redact(f"echo {k}") == "echo [REDACTED]"
    assert secret not in redact(f"later {secret}")


def test_header_secrets_get_no_hint_and_prefix_ops(vault):
    vault.put("u1", "provider:p1", KEY)
    vault.put("u1", "provider:p1:header:x-org", "acme-organisation-0000")
    vault.put("u1", "provider:p10", KEY)
    vault.put("u1", "search:key", KEY)
    assert vault.last4("u1", "provider:p1:header:x-org") == ""
    assert vault.names("u1", "provider:p1:") == ["provider:p1:header:x-org"]
    assert vault.delete_prefix("u1", "provider:p1:") == 1
    vault.delete("u1", "provider:p1")
    assert vault.names("u1") == ["provider:p10", "search:key"]
    with pytest.raises(VaultError):
        vault.delete_prefix("u1", "")
