from __future__ import annotations

from contextlib import ExitStack
from typing import Any

import pytest
from mye_kit.engine import default_engine
from mye_profile.app import create_profile_app
from mye_profile.service import ProfileService
from mye_profile.store import ProfileStore
from profile_helpers import FakeRouter
from starlette.testclient import TestClient


@pytest.fixture
def make(tmp_path):
    """Builds (service, router, client). The client keeps one event loop alive across requests so the
    background document worker runs; `client.drain()` waits for it."""
    with ExitStack() as stack:
        def build(*replies: str, engine: bool = True, router: Any = None, name: str = "profile.db"):
            router = router or FakeRouter(*replies)
            store = ProfileStore(tmp_path / name)
            svc = ProfileService(router=lambda: router, store=store,
                                 engine=default_engine if engine else None)
            client = stack.enter_context(TestClient(create_profile_app(svc)))
            client.drain = lambda: client.portal.call(svc.drain)  # type: ignore[attr-defined]
            stack.callback(lambda: client.portal.call(svc.stop))
            return svc, router, client
        yield build
