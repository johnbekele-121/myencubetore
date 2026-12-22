"""Bring-your-own-key vault: KMS envelope encryption.

encrypt: KMS GenerateDataKey(AES_256, EncryptionContext={userId, provider}) -> AES-256-GCM the API key
         with AAD "<userId>:<provider>"; store only ciphertexts + last4.
decrypt: KMS Decrypt with the same EncryptionContext (wrong user/provider fails) -> AES-GCM open.
Plaintext keys are returned to the caller only, never logged or stored. Only the agent worker role
holds kms:Decrypt on this key (see infra).
"""

from __future__ import annotations

import base64
import os
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Protocol

from cryptography.hazmat.primitives.ciphers.aead import AESGCM


class ByokError(RuntimeError):
    pass


@dataclass(frozen=True)
class ByokRecord:
    user_id: str
    provider: str
    ciphertext: str
    encrypted_key: str
    nonce: str
    last4: str
    created_at: str

    def __repr__(self) -> str:  # never print ciphertext material either
        return f"ByokRecord(user_id={self.user_id!r}, provider={self.provider!r}, last4={self.last4!r})"


class ByokStore(Protocol):
    def get(self, user_id: str, provider: str) -> ByokRecord | None: ...
    def put(self, record: ByokRecord) -> None: ...


class InMemoryByokStore:
    def __init__(self) -> None:
        self._items: dict[tuple[str, str], ByokRecord] = {}

    def get(self, user_id: str, provider: str) -> ByokRecord | None:
        return self._items.get((user_id, provider))

    def put(self, record: ByokRecord) -> None:
        self._items[(record.user_id, record.provider)] = record


class DynamoByokStore:
    """Item: PK=USER#<u>, SK=BYOK#<provider> in the app table."""

    def __init__(self, table: Any) -> None:
        self.table = table

    def get(self, user_id: str, provider: str) -> ByokRecord | None:
        item = self.table.get_item(Key={"PK": f"USER#{user_id}", "SK": f"BYOK#{provider}"}).get("Item")
        if not item:
            return None
        return ByokRecord(user_id, provider, item["ciphertext"], item["encryptedKey"], item["nonce"],
                          item["last4"], item["createdAt"])

    def put(self, r: ByokRecord) -> None:
        self.table.put_item(Item={"PK": f"USER#{r.user_id}", "SK": f"BYOK#{r.provider}",
                                  "ciphertext": r.ciphertext, "encryptedKey": r.encrypted_key,
                                  "nonce": r.nonce, "last4": r.last4, "createdAt": r.created_at})


def _ctx(user_id: str, provider: str) -> dict[str, str]:
    return {"userId": user_id, "provider": provider}


class ByokVault:
    def __init__(self, kms: Any, key_id: str, store: ByokStore) -> None:
        self.kms, self.key_id, self.store = kms, key_id, store

    def save(self, user_id: str, provider: str, api_key: str) -> ByokRecord:
        if len(api_key) < 12:
            raise ByokError("api key looks too short")
        dk = self.kms.generate_data_key(KeyId=self.key_id, KeySpec="AES_256",
                                        EncryptionContext=_ctx(user_id, provider))
        nonce = os.urandom(12)
        ct = AESGCM(dk["Plaintext"]).encrypt(nonce, api_key.encode(), f"{user_id}:{provider}".encode())
        b64 = lambda b: base64.b64encode(b).decode()  # noqa: E731
        rec = ByokRecord(user_id, provider, b64(ct), b64(dk["CiphertextBlob"]), b64(nonce), api_key[-4:],
                         datetime.now(UTC).isoformat())
        self.store.put(rec)
        return rec

    def load(self, user_id: str, provider: str) -> str | None:
        rec = self.store.get(user_id, provider)
        if rec is None:
            return None
        try:
            dk = self.kms.decrypt(CiphertextBlob=base64.b64decode(rec.encrypted_key),
                                  EncryptionContext=_ctx(user_id, provider))
            pt = AESGCM(dk["Plaintext"]).decrypt(base64.b64decode(rec.nonce), base64.b64decode(rec.ciphertext),
                                                f"{user_id}:{provider}".encode())
        except Exception as e:  # never chain the original: it may carry key material
            raise ByokError(f"BYOK decrypt failed for provider {provider} ({type(e).__name__})") from None
        return pt.decode()
