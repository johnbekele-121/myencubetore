from __future__ import annotations

import pytest
from mye_kit.engine import default_engine
from mye_profile.app import create_profile_app
from mye_profile.service import ProfileService
from mye_profile.store import ProfileStore
from profile_helpers import FakeRouter
from starlette.testclient import TestClient


@pytest.fixture
def make(tmp_path):
    def build(*replies: str, engine: bool = True):
        router = FakeRouter(*replies)
        store = ProfileStore(tmp_path / "profile.db")
        svc = ProfileService(router=lambda: router, engine=default_engine if engine else None, store=store)
        return svc, router, TestClient(create_profile_app(svc))
    return build
