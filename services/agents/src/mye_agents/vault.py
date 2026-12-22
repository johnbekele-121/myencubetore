"""Encrypted secret vault (ADR-0001, phase-3 WP2).

AES-256-GCM per secret; the master key lives in the OS keychain (keyring) or, when no keychain backend
exists, in a 0600 file under `.mye-local/`. Plaintext exists only inside `Vault.resolve()`.

Blob layout: version byte (0x01) | 12-byte nonce | ciphertext+tag. AAD is the length-prefixed
(user_id, name) pair, so no two distinct pairs share an AAD.

The backend that holds the master key is recorded in `vault_meta` (`vault.backend`) together with a
key-check value (the AES-GCM encryption of a fixed constant). Once recorded, only that backend is ever
used: a missing key or backend is an error, never a reason to mint a second key.
"""

from __future__ import annotations

import base64
import contextlib
import os
import re
import secrets
import sqlite3
import stat
import struct
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from mye_kit.redact import register_secret, unregister_secret

from .agents_db import REPO_ROOT, AgentsDb

KEYRING_SERVICE = "myencubetore"
KEYRING_USERNAME = "master-key"
DEFAULT_KEY_PATH = REPO_ROOT / ".mye-local" / "master.key"
_KEY_LEN = 32
_NONCE_LEN = 12
_TAG_LEN = 16
_BLOB_VERSION = 1
_KEYCHECK_PLAINTEXT = b"mye-vault-key-check-v1"
_KEYCHECK_AAD = b"mye-vault/keycheck"
_META_BACKEND = "vault.backend"
_META_KEYCHECK = "vault.keycheck"
_NAME_RE = re.compile(r"^[a-z0-9:._-]+$")


class VaultError(Exception):
    """Vault failure; messages never contain key material or plaintext."""


class MasterKey:
    """32 secret bytes with a redacting repr."""

    __slots__ = ("_raw",)

    def __init__(self, raw: bytes) -> None:
        if len(raw) != _KEY_LEN:
            raise VaultError("master key has wrong length")
        self._raw = bytes(raw)

    def reveal(self) -> bytes:
        return self._raw

    def __repr__(self) -> str:
        return "MasterKey(<redacted>)"

    __str__ = __repr__


class MasterKeySource:
    """Finds or creates the master key. MYE_VAULT_BACKEND (or `backend=`) may force `file` or `keyring`.

    `select(recorded)` does all keyring/file I/O and may block (OS keychain prompts); call it off the
    event loop. `used` is the backend name actually used (`keyring` or `file`).
    """

    def __init__(self, backend: str | None = None, path: str | os.PathLike[str] | None = None) -> None:
        self.backend = (backend or os.environ.get("MYE_VAULT_BACKEND") or "auto").lower()
        if self.backend not in ("auto", "file", "keyring"):
            raise VaultError("MYE_VAULT_BACKEND must be 'file' or 'keyring'")
        self.path = Path(path or os.environ.get("MYE_MASTER_KEY_PATH") or DEFAULT_KEY_PATH)
        self.used: str | None = None

    def select(self, recorded: str | None) -> MasterKey:
        """Return the master key. `recorded` is the backend persisted in the vault, if any."""
        if recorded is not None and recorded not in ("file", "keyring"):
            raise VaultError("vault metadata names an unknown key backend")
        if recorded is not None:
            if self.backend not in ("auto", recorded):
                raise VaultError(
                    f"master key is stored in the {recorded} backend but MYE_VAULT_BACKEND={self.backend}"
                )
            if recorded == "keyring":
                key = self._keyring_key(create=False)
                if key is None:
                    raise VaultError(
                        "master key is recorded in the OS keyring but it is unavailable or the key is "
                        "missing; unlock/restore the keyring (a new key would orphan saved secrets)"
                    )
            else:
                if not self.path.exists():
                    raise VaultError(
                        f"master key file {self.path} is recorded but missing; restore it from backup "
                        "(a new key would orphan saved secrets)"
                    )
                key = self._file_key(create=False)
            self.used = recorded
            return key
        if self.backend == "file":
            key = self._file_key(create=True)
            self.used = "file"
            return key
        if self.backend == "keyring":
            key = self._keyring_key(create=True)
            if key is None:
                raise VaultError("OS keyring is unavailable")
            self.used = "keyring"
            return key
        if self.path.exists():  # an existing key file wins over the keyring
            self.used = "file"
            return self._file_key(create=False)
        key = self._keyring_key(create=True)
        if key is not None:
            self.used = "keyring"
            return key
        self.used = "file"
        return self._file_key(create=True)

    def _keyring_key(self, *, create: bool) -> MasterKey | None:
        try:
            import keyring

            stored = keyring.get_password(KEYRING_SERVICE, KEYRING_USERNAME)
            if stored:
                return MasterKey(base64.b64decode(stored, validate=True))
            if not create:
                return None
            key = MasterKey(secrets.token_bytes(_KEY_LEN))
            keyring.set_password(KEYRING_SERVICE, KEYRING_USERNAME, base64.b64encode(key.reveal()).decode())
            return key
        except VaultError:
            raise
        except ValueError:
            raise VaultError("OS keyring holds a malformed master key") from None
        except Exception:  # NoKeyringError, fail backend, locked keychain, ...
            return None

    def _file_key(self, *, create: bool) -> MasterKey:
        p = self.path
        if create and not p.exists():
            p.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            self._create_file(p)
        return MasterKey(self._read_file(p))

    @staticmethod
    def _create_file(p: Path) -> None:
        """Write the key to a private temp file in the same dir, fsync, then publish without clobbering."""
        raw = secrets.token_bytes(_KEY_LEN)
        tmp = p.with_name(f".{p.name}.{secrets.token_hex(6)}.tmp")
        fd = os.open(tmp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(raw)
                f.flush()
                os.fsync(f.fileno())
            try:
                os.link(tmp, p)  # atomic and never overwrites a key a concurrent starter just made
            except FileExistsError:
                pass
            except OSError:
                os.replace(tmp, p)  # filesystem without hard links
        finally:
            tmp.unlink(missing_ok=True)
        dfd = os.open(p.parent, os.O_RDONLY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)

    @staticmethod
    def _read_file(p: Path) -> bytes:
        try:
            fd = os.open(p, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        except OSError:
            raise VaultError(f"master key file {p} cannot be opened") from None
        with os.fdopen(fd, "rb") as f:
            st = os.fstat(f.fileno())
            if not stat.S_ISREG(st.st_mode):
                raise VaultError(f"master key file {p} is not a regular file")
            uid = getattr(os, "getuid", None)
            if uid is not None and st.st_uid != uid():
                raise VaultError(f"master key file {p} is not owned by the current user (chown it)")
            if stat.S_IMODE(st.st_mode) & 0o077:
                raise VaultError(f"master key file {p} must not be accessible by group/other (chmod 600)")
            if st.st_size != _KEY_LEN:
                raise VaultError(f"master key file {p} has wrong length")
            raw = f.read(_KEY_LEN + 1)
        if len(raw) != _KEY_LEN:
            raise VaultError(f"master key file {p} has wrong length")
        return raw


def _check_name(name: str) -> None:
    if not name or len(name) > 128 or not _NAME_RE.match(name):
        raise VaultError("invalid secret name")


def _aad(user_id: str, name: str) -> bytes:
    """Unambiguous: each field is prefixed with its 4-byte big-endian byte length."""
    u, n = user_id.encode(), name.encode()
    return struct.pack(">I", len(u)) + u + struct.pack(">I", len(n)) + n


class Vault:
    """Implements seams.SecretVault over the `secrets` table.

    The constructor is cheap and does no I/O. The master key is loaded (keyring/file access, which can
    block) by `open()`, or lazily on first use; build and `open()` it in `asyncio.to_thread` at startup.
    """

    def __init__(self, db: AgentsDb, key_source: MasterKeySource | None = None) -> None:
        self._db = db
        self._source = key_source or MasterKeySource()
        self._key: MasterKey | None = None
        self._aead: AESGCM | None = None
        self._open_lock = threading.Lock()
        self._reg_lock = threading.Lock()
        self._registered: dict[tuple[str, str], str] = {}

    def __repr__(self) -> str:
        return "Vault()"

    __str__ = __repr__

    # -- key loading -------------------------------------------------------------------------------

    def open(self) -> Vault:
        """Load the master key once (idempotent) and verify it against the stored key-check."""
        self._ensure()
        return self

    def _ensure(self) -> AESGCM:
        aead = self._aead
        if aead is not None:
            return aead
        with self._open_lock:
            fresh = self._aead is None
            if fresh:
                self._load()
            aead = self._aead
        if aead is None:  # _load either sets it or raises
            raise VaultError("vault is not open")
        if fresh:
            self._register_saved()
        return aead

    def _register_saved(self) -> None:
        """Make every saved secret redactable from the moment the vault opens, not only after its first
        resolve(): an error path may echo a key before anything resolved it."""
        for user_id, name in self._db.execute("SELECT user_id, name FROM secrets"):
            self._peek(str(user_id), str(name))

    def _meta_get(self, key: str) -> str | None:
        rows = self._db.execute("SELECT value FROM vault_meta WHERE key=?", (key,))
        return str(rows[0][0]) if rows else None

    def _load(self) -> None:
        self._db.execute("CREATE TABLE IF NOT EXISTS vault_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
        recorded = self._meta_get(_META_BACKEND)
        check = self._meta_get(_META_KEYCHECK)
        if (recorded is None) != (check is None):
            raise VaultError("vault metadata is incomplete; refusing to continue")
        if recorded is None and self._db.execute("SELECT 1 FROM secrets LIMIT 1"):
            raise VaultError("saved secrets exist but the vault has no key record")
        key = self._source.select(recorded)
        aead = AESGCM(key.reveal())
        if check is not None:
            try:
                blob = base64.b64decode(check, validate=True)
                ok = blob[:1] == bytes([_BLOB_VERSION]) and (
                    aead.decrypt(blob[1 : 1 + _NONCE_LEN], blob[1 + _NONCE_LEN :], _KEYCHECK_AAD)
                    == _KEYCHECK_PLAINTEXT
                )
            except (InvalidTag, ValueError):
                ok = False
            if not ok:
                raise VaultError("master key does not match the stored secrets")
        else:
            backend = self._source.used or "file"
            nonce = secrets.token_bytes(_NONCE_LEN)
            blob = bytes([_BLOB_VERSION]) + nonce + aead.encrypt(nonce, _KEYCHECK_PLAINTEXT, _KEYCHECK_AAD)
            with self._db.transaction() as tx:
                tx("INSERT OR REPLACE INTO vault_meta (key, value) VALUES (?, ?)", (_META_BACKEND, backend))
                tx(
                    "INSERT OR REPLACE INTO vault_meta (key, value) VALUES (?, ?)",
                    (_META_KEYCHECK, base64.b64encode(blob).decode()),
                )
        self._key = key
        self._aead = aead

    # -- redaction bookkeeping ---------------------------------------------------------------------

    @staticmethod
    def _min_len(name: str) -> int:
        # Keys must be >= 8 characters to be masked; header values may be shorter (>= 4).
        return 4 if ":header:" in name else 8

    def _register(self, user_id: str, name: str, plaintext: str) -> None:
        min_len = self._min_len(name)
        if len(plaintext) < min_len:
            return  # not masked, so nothing to track
        with self._reg_lock:
            self._registered[(user_id, name)] = plaintext
        register_secret(plaintext, min_len=min_len)

    def _unregister(self, user_id: str, name: str, plaintext: str | None = None) -> None:
        with self._reg_lock:
            known = self._registered.pop((user_id, name), None)
            value = plaintext if plaintext is not None else known
            if value is not None and value not in self._registered.values():
                unregister_secret(value)

    def _peek(self, user_id: str, name: str) -> str | None:
        """Decrypt without raising (None if absent or undecryptable); for cleanup bookkeeping only."""
        try:
            with self.resolve(user_id, name) as value:
                return value
        except (KeyError, VaultError):
            return None

    def _checkpoint(self) -> None:
        """Best effort: flush deleted ciphertext out of the WAL. SQLite refuses a checkpoint inside an
        open transaction (e.g. a settings write that wraps the vault), so skip it then; the next
        delete or SQLite's automatic checkpoint catches up."""
        with contextlib.suppress(sqlite3.OperationalError):
            self._db.execute("PRAGMA wal_checkpoint(TRUNCATE)")

    # -- SecretVault -------------------------------------------------------------------------------

    def put(self, user_id: str, name: str, plaintext: str) -> str:
        _check_name(name)
        if not isinstance(plaintext, str) or not 1 <= len(plaintext) <= 4096:
            raise VaultError("secret value must be 1..4096 characters")
        aead = self._ensure()
        old = self._peek(user_id, name)
        nonce = secrets.token_bytes(_NONCE_LEN)
        blob = (
            bytes([_BLOB_VERSION])
            + nonce
            + aead.encrypt(nonce, plaintext.encode(), _aad(user_id, name))
        )
        # Display hint only for API keys long enough that 4 characters reveal little; never for headers.
        last4 = plaintext[-4:] if len(plaintext) >= 12 and ":header:" not in name else ""
        self._db.execute(
            "INSERT INTO secrets (user_id, name, blob, last4, updated_at) VALUES (?, ?, ?, ?, ?) "
            "ON CONFLICT(user_id, name) DO UPDATE SET blob=excluded.blob, last4=excluded.last4, "
            "updated_at=excluded.updated_at",
            (user_id, name, blob, last4, datetime.now(UTC).isoformat()),
        )
        if old is not None and old != plaintext:
            self._unregister(user_id, name, old)
        self._register(user_id, name, plaintext)
        if old is not None and old != plaintext:
            self._checkpoint()  # the old ciphertext is gone from the main file and the WAL
        return last4

    def delete(self, user_id: str, name: str) -> None:
        self._ensure()
        old = self._peek(user_id, name)  # decrypt first: unregister needs the value
        self._db.execute("DELETE FROM secrets WHERE user_id=? AND name=?", (user_id, name))
        self._unregister(user_id, name, old)
        self._checkpoint()

    def has(self, user_id: str, name: str) -> bool:
        return bool(self._db.execute("SELECT 1 FROM secrets WHERE user_id=? AND name=?", (user_id, name)))

    def last4(self, user_id: str, name: str) -> str | None:
        rows = self._db.execute("SELECT last4 FROM secrets WHERE user_id=? AND name=?", (user_id, name))
        return str(rows[0][0]) if rows else None

    def names(self, user_id: str, prefix: str = "") -> list[str]:
        rows = self._db.execute("SELECT name FROM secrets WHERE user_id=? ORDER BY name", (user_id,))
        return [str(r[0]) for r in rows if str(r[0]).startswith(prefix)]

    def delete_prefix(self, user_id: str, prefix: str) -> int:
        if not prefix:
            raise VaultError("delete_prefix needs a non-empty prefix")
        self._ensure()
        doomed = self.names(user_id, prefix)
        olds = {name: self._peek(user_id, name) for name in doomed}
        with self._db.transaction() as tx:
            for name in doomed:
                tx("DELETE FROM secrets WHERE user_id=? AND name=?", (user_id, name))
        for name, old in olds.items():
            self._unregister(user_id, name, old)
        self._checkpoint()
        return len(doomed)

    @contextmanager
    def resolve(self, user_id: str, name: str) -> Iterator[str]:
        aead = self._ensure()
        rows = self._db.execute("SELECT blob FROM secrets WHERE user_id=? AND name=?", (user_id, name))
        if not rows:
            raise KeyError(name)
        blob = bytes(rows[0][0])  # type: ignore[arg-type]
        if len(blob) < 1 + _NONCE_LEN + _TAG_LEN:
            raise VaultError(f"cannot decrypt secret {name}")
        if blob[0] != _BLOB_VERSION:
            raise VaultError(f"secret {name} has an unsupported blob version")
        try:
            plaintext = aead.decrypt(
                blob[1 : 1 + _NONCE_LEN], blob[1 + _NONCE_LEN :], _aad(user_id, name)
            ).decode()
        except (InvalidTag, ValueError, UnicodeDecodeError):
            raise VaultError(f"cannot decrypt secret {name}") from None
        self._register(user_id, name, plaintext)
        try:
            yield plaintext
        finally:
            del plaintext


__all__ = ["MasterKey", "MasterKeySource", "Vault", "VaultError"]
