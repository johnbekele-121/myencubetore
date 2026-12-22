"""Shared fakes for the settings tests: in-memory vault, service factory, response scanners."""

from __future__ import annotations

from contextlib import contextmanager

from mye_agents.agents_db import AgentsDb
from mye_agents.llm.config import load_routing
from mye_agents.settings import SettingsService

KEY = "sk-fake-key-1234567890abcd"
HDR = "hdr-secret-value-9876"


class FakeVault:
    def __init__(self) -> None:
        self.d: dict[tuple[str, str], str] = {}

    def put(self, user_id, name, plaintext):
        self.d[(user_id, name)] = plaintext
        return plaintext[-4:] if len(plaintext) >= 12 and ":header:" not in name else ""

    def delete(self, user_id, name):
        self.d.pop((user_id, name), None)

    def has(self, user_id, name):
        return (user_id, name) in self.d

    def last4(self, user_id, name):
        v = self.d.get((user_id, name))
        return None if v is None else (v[-4:] if len(v) >= 12 and ":header:" not in name else "")

    def names(self, user_id, prefix=""):
        return sorted(n for (u, n) in self.d if u == user_id and n.startswith(prefix))

    def delete_prefix(self, user_id, prefix):
        doomed = self.names(user_id, prefix)
        for n in doomed:
            del self.d[(user_id, n)]
        return len(doomed)

    @contextmanager
    def resolve(self, user_id, name):
        if (user_id, name) not in self.d:
            raise KeyError(name)
        yield self.d[(user_id, name)]


async def fake_resolver(host: str, port: int) -> list[str]:
    """No network in tests: every name resolves to a public documentation address."""
    return ["203.0.113.7"]


def make_service(env=None, vault=None, client=None, routing=None, resolver=fake_resolver) -> SettingsService:
    return SettingsService(AgentsDb(":memory:"), vault if vault is not None else FakeVault(),
                           env or {}, routing or load_routing(), http_client=client, resolver=resolver)


def provider_body(pid="local", **kw):
    body = {"id": pid, "name": "Local", "protocol": "openai", "baseUrl": "http://localhost:11434/v1"}
    body.update(kw)
    return body
