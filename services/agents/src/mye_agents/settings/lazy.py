"""Lazy credentials for saved providers: plaintext is read from the vault per request and never cached."""

from __future__ import annotations

from collections.abc import Iterator, Mapping

from ..llm.config import Secret
from ..llm.provider import AuthError
from ..seams import SecretVault, provider_header_name, provider_key_name


def _read(vault: SecretVault, user_id: str, name: str) -> str | None:
    """Plaintext for this request only (the vault owns redaction registration). None if absent; any other
    vault failure (e.g. VaultError: master key mismatch) becomes an AuthError that carries no secret."""
    try:
        with vault.resolve(user_id, name) as value:
            return str(value)
    except KeyError:
        return None
    except Exception:
        raise AuthError("the secret vault is unavailable; check the vault settings") from None


class VaultSecret(Secret):
    """Drop-in for `Secret`: `reveal()` opens `vault.resolve(...)` and returns the plaintext for that request
    only. Nothing is stored on the instance, so repr/eq/hash only involve names."""

    __slots__ = ("_name", "_pid", "_user", "_vault")

    def __init__(self, vault: SecretVault, user_id: str, provider_id: str) -> None:
        self._vault = vault
        self._user = user_id
        self._pid = provider_id
        self._name = provider_key_name(provider_id)

    def reveal(self) -> str:
        value = _read(self._vault, self._user, self._name)
        if not value:
            raise AuthError(f"no API key saved for provider {self._pid}")
        return value

    @property
    def last4(self) -> str:
        return self._vault.last4(self._user, self._name) or ""

    def __repr__(self) -> str:
        return f"VaultSecret('{self._name}', …{self.last4})"

    __str__ = __repr__

    def __eq__(self, other: object) -> bool:
        return isinstance(other, VaultSecret) and (other._user, other._name) == (self._user, self._name)

    def __hash__(self) -> int:
        return hash((self._user, self._name))

    def __bool__(self) -> bool:
        return True


class LazyHeaders(Mapping[str, str]):
    """Extra provider headers whose values live in the vault; resolved on each read (i.e. each request)."""

    def __init__(self, vault: SecretVault, user_id: str, provider_id: str, names: list[str]) -> None:
        self._vault = vault
        self._user = user_id
        self._pid = provider_id
        self._names = tuple(names)

    def __getitem__(self, name: str) -> str:
        if name not in self._names:
            raise KeyError(name)
        value = _read(self._vault, self._user, provider_header_name(self._pid, name))
        if value is None:
            raise AuthError(f"no value saved for header {name} of provider {self._pid}")
        return value

    def __iter__(self) -> Iterator[str]:
        return iter(self._names)

    def __len__(self) -> int:
        return len(self._names)

    def __repr__(self) -> str:
        return f"LazyHeaders({list(self._names)})"

    def __eq__(self, other: object) -> bool:
        return isinstance(other, LazyHeaders) and (other._user, other._pid, other._names) == (
            self._user, self._pid, self._names)

    def __hash__(self) -> int:
        return hash((self._user, self._pid, self._names))
