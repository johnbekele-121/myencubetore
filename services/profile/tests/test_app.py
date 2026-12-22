from mye_profile.app import create_profile_app
from starlette.testclient import TestClient


def test_health():
    r = TestClient(create_profile_app()).get("/v1/profile/health")
    assert r.status_code == 200 and r.json() == {"ok": True}
