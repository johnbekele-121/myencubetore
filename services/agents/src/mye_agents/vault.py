"""Encrypted secret vault (ADR-0001, phase-3 WP2).

AES-256-GCM per secret; the master key lives in the OS keychain (keyring) or, when no keychain backend
exists, in a 0600 file under `.mye-local/`. Plaintext exists only inside `Vault.resolve()`.
"""

from __future__ import annotations

import base64
import os
import re
import secrets
import stat
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from mye_kit.redact import register_secret

from .agents_db import REPO_ROOT, AgentsDb

KEYRING_SERVICE = "myencubetore"
KEYRING_USERNAME = "master-key"
DEFAULT_KEY_PATH = REPO_ROOT / ".mye-local" / "master.key"
_KEY_LEN = 32
_NONCE_LEN = 12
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
    """Loads or creates the master key: keyring first, file fallback (MYE_VAULT_BACKEND forces one)."""

    def __init__(self, backend: str | None = None, path: str | os.PathLike[str] | None = None) -> None:
        self.backend = (backend or os.environ.get("MYE_VAULT_BACKEND") or "auto").lower()
        if self.backend not in ("auto", "file", "keyring"):
            raise VaultError("MYE_VAULT_BACKEND must be 'file' or 'keyring'")
        self.path = Path(path or os.environ.get("MYE_MASTER_KEY_PATH") or DEFAULT_KEY_PATH)
        self.used: str | None = None

    def get(self) -> MasterKey:
        if self.backend == "file":
            return self._file_key()
        if self.backend == "keyring":
            key = self._keyring_key()
            if key is None:
                raise VaultError("OS keyring is unavailable")
            return key
        key = self._keyring_key()
        return key if key is not None else self._file_key()

    def _keyring_key(self) -> MasterKey | None:
        try:
            import keyring

            stored = keyring.get_password(KEYRING_SERVICE, KEYRING_USERNAME)
            if stored:
                key = MasterKey(base64.b64decode(stored))
            else:
                key = MasterKey(secrets.token_bytes(_KEY_LEN))
                keyring.set_password(
                    KEYRING_SERVICE, KEYRING_USERNAME, base64.b64encode(key.reveal()).decode()
                )
        except VaultError:
            raise
        except Exception:  # NoKeyringError, fail backend, locked keychain, ...
            return None
        self.used = "keyring"
        return key

    def _file_key(self) -> MasterKey:
        p = self.path
        if not p.exists():
            p.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            raw = secrets.token_bytes(_KEY_LEN)
            try:
                fd = os.open(p, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            except FileExistsError:
                pass  # lost a creation race; read it below
            else:
                with os.fdopen(fd, "wb") as f:
                    f.write(raw)
                self.used = "file"
                return MasterKey(raw)
        mode = stat.S_IMODE(p.stat().st_mode)
        if mode & 0o077:
            raise VaultError(f"master key file {p} must not be accessible by group/other (chmod 600)")
        raw = p.read_bytes()
        if len(raw) != _KEY_LEN:
            raise VaultError(f"master key file {p} has wrong length")
        self.used = "file"
        return MasterKey(raw)


def _check_name(name: str) -> None:
    if not name or len(name) > 128 or not _NAME_RE.match(name):
        raise VaultError("invalid secret name")


class Vault:
    """Implements seams.SecretVault over the `secrets` table."""

    def __init__(self, db: AgentsDb, key_source: MasterKeySource | None = None) -> None:
        self._db = db
        self._source = key_source or MasterKeySource()
        self._key = self._source.get()
        self._aead = AESGCM(self._key.reveal())

    def __repr__(self) -> str:
        return "Vault()"

    __str__ = __repr__

    @staticmethod
    def _aad(user_id: str, name: str) -> bytes:
        return f"{user_id}:{name}".encode()

    def put(self, user_id: str, name: str, plaintext: str) -> str:
        _check_name(name)
        if not isinstance(plaintext, str) or not 1 <= len(plaintext) <= 4096:
            raise VaultError("secret value must be 1..4096 characters")
        nonce = secrets.token_bytes(_NONCE_LEN)
        blob = nonce + self._aead.encrypt(nonce, plaintext.encode(), self._aad(user_id, name))
        # Display hint only for API keys long enough that 4 characters reveal little; never for headers.
        last4 = plaintext[-4:] if len(plaintext) >= 12 and ":header:" not in name else ""
        self._db.execute(
            "INSERT INTO secrets (user_id, name, blob, last4, updated_at) VALUES (?, ?, ?, ?, ?) "
            "ON CONFLICT(user_id, name) DO UPDATE SET blob=excluded.blob, last4=excluded.last4, "
            "updated_at=excluded.updated_at",
            (user_id, name, blob, last4, datetime.now(UTC).isoformat()),
        )
        return last4

    def delete(self, user_id: str, name: str) -> None:
        self._db.execute("DELETE FROM secrets WHERE user_id=? AND name=?", (user_id, name))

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
        doomed = self.names(user_id, prefix)
        with self._db.transaction() as tx:
            for name in doomed:
                tx("DELETE FROM secrets WHERE user_id=? AND name=?", (user_id, name))
        return len(doomed)

    @contextmanager
    def resolve(self, user_id: str, name: str) -> Iterator[str]:
        rows = self._db.execute("SELECT blob FROM secrets WHERE user_id=? AND name=?", (user_id, name))
        if not rows:
            raise KeyError(name)
        blob = bytes(rows[0][0])  # type: ignore[arg-type]
        try:
            plaintext = self._aead.decrypt(
                blob[:_NONCE_LEN], blob[_NONCE_LEN:], self._aad(user_id, name)
            ).decode()
        except (InvalidTag, ValueError, UnicodeDecodeError):
            raise VaultError(f"cannot decrypt secret {name}") from None
        register_secret(plaintext)
        try:
            yield plaintext
        finally:
            del plaintext


__all__ = ["MasterKey", "MasterKeySource", "Vault", "VaultError"]
