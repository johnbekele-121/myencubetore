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
    return Vault(db, MasterKeySource(backend="file", path=key_path)).open()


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
    assert len(blob) == 1 + 12 + len(KEY) + 16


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
    Vault(db, MasterKeySource(backend="file", path=tmp_path / "k1")).open().put("u1", "a", KEY)
    # recorded backend is file but this key file does not exist: no new key is minted
    with pytest.raises(VaultError, match="missing"):
        Vault(db, MasterKeySource(backend="file", path=tmp_path / "k2")).open()
    assert not (tmp_path / "k2").exists()


def test_file_created_0600_in_0700_dir(vault, key_path):
    assert stat.S_IMODE(key_path.stat().st_mode) == 0o600
    assert stat.S_IMODE(key_path.parent.stat().st_mode) == 0o700
    assert key_path.stat().st_size == 32


def test_file_key_is_stable_across_instances(db, key_path):
    Vault(db, MasterKeySource(backend="file", path=key_path)).open().put("u1", "a", KEY)
    with Vault(db, MasterKeySource(backend="file", path=key_path)).open().resolve("u1", "a") as k:
        assert k == KEY


def test_refuses_loose_permissions(db, key_path):
    key_path.parent.mkdir(mode=0o700)
    key_path.write_bytes(os.urandom(32))
    key_path.chmod(0o644)
    with pytest.raises(VaultError, match="chmod 600"):
        Vault(db, MasterKeySource(backend="file", path=key_path)).open()


def test_refuses_wrong_length(db, key_path):
    key_path.parent.mkdir(mode=0o700)
    key_path.write_bytes(b"short")
    key_path.chmod(0o600)
    with pytest.raises(VaultError, match="wrong length"):
        Vault(db, MasterKeySource(backend="file", path=key_path)).open()


@pytest.fixture
def fake_keyring(monkeypatch):
    store: dict[tuple[str, str], str] = {}
    monkeypatch.setattr(keyring, "get_password", lambda s, u: store.get((s, u)))
    monkeypatch.setattr(keyring, "set_password", lambda s, u, p: store.__setitem__((s, u), p))
    return store


def test_keyring_used_when_available(db, key_path, fake_keyring):
    src = MasterKeySource(backend="auto", path=key_path)
    v = Vault(db, src).open()
    assert src.used == "keyring"
    assert not key_path.exists()
    raw = base64.b64decode(fake_keyring[("myencubetore", "master-key")])
    assert len(raw) == 32
    v.put("u1", "a", KEY)
    # a second vault reads the same keyring entry
    with Vault(db, MasterKeySource(backend="keyring", path=key_path)).open().resolve("u1", "a") as k:
        assert k == KEY


def test_fallback_to_file_on_no_keyring(db, key_path, monkeypatch):
    def boom(*_a):
        raise keyring.errors.NoKeyringError("none")

    monkeypatch.setattr(keyring, "get_password", boom)
    src = MasterKeySource(backend="auto", path=key_path)
    Vault(db, src).open()
    assert src.used == "file"
    assert key_path.exists()


def test_forced_keyring_without_backend_errors(db, key_path, monkeypatch):
    def boom(*_a):
        raise keyring.errors.NoKeyringError("none")

    monkeypatch.setattr(keyring, "get_password", boom)
    with pytest.raises(VaultError):
        Vault(db, MasterKeySource(backend="keyring", path=key_path)).open()


def test_env_forces_file_backend(db, key_path, monkeypatch):
    monkeypatch.setenv("MYE_VAULT_BACKEND", "file")
    monkeypatch.setenv("MYE_MASTER_KEY_PATH", str(key_path))
    src = MasterKeySource()
    Vault(db, src).open()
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


def test_constructor_does_no_io(db, key_path):
    Vault(db, MasterKeySource(backend="file", path=key_path))
    assert not key_path.exists()


def test_lazy_open_on_first_use(db, key_path):
    v = Vault(db, MasterKeySource(backend="file", path=key_path))
    v.put("u1", "a", KEY)
    assert key_path.exists()


def test_backend_recorded_and_keycheck_stored(vault, db):
    rows = dict(db.execute("SELECT key, value FROM vault_meta"))
    assert rows["vault.backend"] == "file"
    assert rows["vault.keycheck"]


def test_recorded_keyring_missing_key_raises_without_file_fallback(db, key_path, fake_keyring):
    Vault(db, MasterKeySource(backend="auto", path=key_path)).open()
    assert db.execute("SELECT value FROM vault_meta WHERE key='vault.backend'")[0][0] == "keyring"
    fake_keyring.clear()  # the keychain entry vanished
    with pytest.raises(VaultError, match="keyring"):
        Vault(db, MasterKeySource(backend="auto", path=key_path)).open()
    assert not key_path.exists()
    assert fake_keyring == {}


def test_recorded_keyring_unavailable_raises(db, key_path, fake_keyring, monkeypatch):
    Vault(db, MasterKeySource(backend="auto", path=key_path)).open()

    def boom(*_a):
        raise keyring.errors.NoKeyringError("none")

    monkeypatch.setattr(keyring, "get_password", boom)
    with pytest.raises(VaultError, match="unavailable"):
        Vault(db, MasterKeySource(backend="auto", path=key_path)).open()
    assert not key_path.exists()


def test_recorded_file_ignores_keyring(db, key_path, fake_keyring):
    Vault(db, MasterKeySource(backend="file", path=key_path)).open()
    v = Vault(db, MasterKeySource(backend="auto", path=key_path)).open()
    assert v._source.used == "file"
    assert fake_keyring == {}


def test_recorded_backend_conflicts_with_explicit_env(db, key_path, fake_keyring):
    Vault(db, MasterKeySource(backend="file", path=key_path)).open()
    with pytest.raises(VaultError, match="stored in the file backend"):
        Vault(db, MasterKeySource(backend="keyring", path=key_path)).open()


def test_existing_key_file_wins_over_keyring_when_nothing_recorded(db, key_path, fake_keyring):
    MasterKeySource(backend="file", path=key_path).select(None)
    src = MasterKeySource(backend="auto", path=key_path)
    Vault(db, src).open()
    assert src.used == "file"
    assert fake_keyring == {}


def test_keycheck_mismatch_raises(db, key_path):
    Vault(db, MasterKeySource(backend="file", path=key_path)).open()
    key_path.write_bytes(os.urandom(32))  # same path, different key
    with pytest.raises(VaultError, match="master key does not match the stored secrets"):
        Vault(db, MasterKeySource(backend="file", path=key_path)).open()


def test_secrets_without_key_record_refused(db, key_path):
    db.execute("INSERT INTO secrets VALUES ('u1', 'a', x'00', '', 'now')")
    with pytest.raises(VaultError, match="no key record"):
        Vault(db, MasterKeySource(backend="file", path=key_path)).open()
    assert not key_path.exists()


def test_key_file_created_atomically_no_temp_left(vault, key_path):
    assert stat.S_IMODE(key_path.stat().st_mode) == 0o600
    assert [p.name for p in key_path.parent.iterdir()] == ["master.key"]


def test_existing_key_file_not_overwritten(db, key_path):
    key_path.parent.mkdir(mode=0o700)
    raw = os.urandom(32)
    key_path.write_bytes(raw)
    key_path.chmod(0o600)
    Vault(db, MasterKeySource(backend="file", path=key_path)).open()
    assert key_path.read_bytes() == raw


def test_0644_key_file_refused(db, key_path):
    key_path.parent.mkdir(mode=0o700)
    key_path.write_bytes(os.urandom(32))
    key_path.chmod(0o644)
    with pytest.raises(VaultError, match="chmod 600"):
        Vault(db, MasterKeySource(backend="file", path=key_path)).open()


def test_key_file_symlink_refused(db, key_path, tmp_path):
    key_path.parent.mkdir(mode=0o700)
    real = tmp_path / "real.key"
    real.write_bytes(os.urandom(32))
    real.chmod(0o600)
    key_path.symlink_to(real)
    with pytest.raises(VaultError):
        Vault(db, MasterKeySource(backend="file", path=key_path)).open()


def test_key_file_wrong_owner_refused(db, key_path, monkeypatch):
    key_path.parent.mkdir(mode=0o700)
    key_path.write_bytes(os.urandom(32))
    key_path.chmod(0o600)
    monkeypatch.setattr(os, "getuid", lambda: os.stat(key_path).st_uid + 1)
    with pytest.raises(VaultError, match="not owned"):
        Vault(db, MasterKeySource(backend="file", path=key_path)).open()


def test_aad_is_unambiguous(vault, db):
    vault.put("a:b", "c", KEY)
    vault.put("a", "b:c", "sk-test-2222222222222222")
    blobs = {(u, n): b for u, n, b in db.execute("SELECT user_id, name, blob FROM secrets")}
    # swap the blobs: the old "user:name" AAD would have been identical for both
    db.execute("UPDATE secrets SET blob=? WHERE user_id='a:b' AND name='c'", (blobs[("a", "b:c")],))
    db.execute("UPDATE secrets SET blob=? WHERE user_id='a' AND name='b:c'", (blobs[("a:b", "c")],))
    for u, n in (("a:b", "c"), ("a", "b:c")):
        with pytest.raises(VaultError, match="cannot decrypt"), vault.resolve(u, n):
            pass


def test_unknown_blob_version_rejected(vault, db):
    vault.put("u1", "a", KEY)
    blob = bytearray(bytes(db.execute("SELECT blob FROM secrets")[0][0]))
    assert blob[0] == 1
    blob[0] = 2
    db.execute("UPDATE secrets SET blob=?", (bytes(blob),))
    with pytest.raises(VaultError, match="unsupported blob version"), vault.resolve("u1", "a"):
        pass


def test_delete_unregisters_secret(vault):
    secret = "fake-secret-3333333333"  # noqa: S105
    vault.put("u1", "a", secret)
    assert redact(secret) == "[REDACTED]"
    vault.delete("u1", "a")
    assert redact(f"x {secret}") == f"x {secret}"


def test_delete_prefix_unregisters_but_keeps_shared_value(vault):
    shared = "fake-secret-4444444444"
    vault.put("u1", "provider:p1", shared)
    vault.put("u1", "provider:p1:header:x-org", "orgvalue")
    vault.put("u1", "provider:p2", shared)
    assert redact("orgvalue") == "[REDACTED]"  # headers register from 4 chars
    vault.delete_prefix("u1", "provider:p1")
    assert redact("orgvalue") == "orgvalue"
    assert redact(shared) == "[REDACTED]"  # still held by provider:p2
    vault.delete("u1", "provider:p2")
    assert redact(shared) == shared


def test_overwrite_unregisters_old_value(vault):
    old, new = "fake-secret-5555555555", "fake-secret-6666666666"
    vault.put("u1", "a", old)
    vault.put("u1", "a", new)
    assert redact(old) == old
    assert redact(new) == "[REDACTED]"


def test_short_header_value_registered_from_4_chars(vault):
    vault.put("u1", "provider:p:header:x-a", "ab12")
    assert redact("v=ab12") == "v=[REDACTED]"
    vault.put("u1", "provider:p:key2", "ab12")  # keys under 8 chars are not registered
    vault.delete("u1", "provider:p:header:x-a")
    assert redact("v=ab12") == "v=ab12"


def test_delete_checkpoints_wal(tmp_path, key_path):
    d = AgentsDb(tmp_path / "agents.db")
    try:
        v = Vault(d, MasterKeySource(backend="file", path=key_path)).open()
        v.put("u1", "a", KEY)
        v.delete("u1", "a")
        wal = tmp_path / "agents.db-wal"
        assert not wal.exists() or wal.stat().st_size == 0
    finally:
        d.close()


def test_delete_inside_an_open_transaction(vault, db):
    vault.put("u1", "provider:p", "fake-secret-0000000000000000")
    with db.transaction():
        vault.delete("u1", "provider:p")
        vault.put("u1", "provider:q", "fake-secret-1111111111111111")
    assert vault.names("u1") == ["provider:q"]


def test_saved_secrets_are_redacted_right_after_open_without_resolve(db, key_path):
    from mye_kit.redact import unregister_secret

    secret = "fake-key-0000-saved-secret"  # noqa: S105
    v1 = Vault(db, MasterKeySource(backend="file", path=key_path)).open()
    v1.put("u1", "provider:p9", secret)
    unregister_secret(secret)  # simulate a fresh process: nothing registered yet
    assert redact(f"x {secret}") == f"x {secret}"
    Vault(db, MasterKeySource(backend="file", path=key_path)).open()
    assert redact(f"x {secret}") == "x [REDACTED]"
    unregister_secret(secret)
