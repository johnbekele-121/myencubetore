import json

import httpx
import pytest
from mye_agents.sinks import Applied, BundleSink, HttpApiSink
from mye_agents.skeleton import build_skeleton
from mye_kit.contracts import ReportPatch

SCN = {"market": "DE", "funding": "bootstrapped"}
TOKEN = "tok-synthetic-123"  # noqa: S105


def report():
    return build_skeleton("idea-one", "A tool that helps teams plan shared work", SCN)


def patch(base=1, ops=None):
    return ReportPatch.model_validate({
        "ideaId": "idea-one", "baseVersion": base, "author": {"kind": "persona", "id": "market"},
        "reason": "because",
        "ops": ops or [{"op": "setThesis", "thesis": "A different thesis here"}],
    })


async def test_bundle_sink(tmp_path):
    out = tmp_path / "sub" / "b.json"
    s = BundleSink(out)
    assert await s.init_report(report()) == 1
    bad = await s.apply(patch(base=5))
    assert bad == Applied(ok=False, version=1, error="stale baseVersion")
    ok = await s.apply(patch(ops=[
        {"op": "setThesis", "thesis": "A different thesis here"},
        {"op": "setScore", "dimension": "market", "score": 7},
        {"op": "setAssumption", "assumptionId": "A1", "status": "open"},
    ]))
    assert ok.ok and ok.version == 2 and len(ok.pending_score_ops) == 1
    assert (await s.apply(patch(base=2))).version == 3
    assert (await s.read("idea-one"))["thesis"] == "A different thesis here"
    b = s.bundle()
    assert b["report"]["version"] == 3 and len(b["patches"]) == 2
    assert b["pendingScoreOps"][0]["op"] == "setScore" and len(b["warnings"]) == 1
    s.write()
    assert json.loads(out.read_text()) == b
    assert BundleSink().write() is None


def make(handler, **kw):
    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    return HttpApiSink("http://api.test", client=client, **kw)


async def test_http_init_and_headers():
    seen = []

    def h(req: httpx.Request):
        seen.append(req)
        return httpx.Response(201, json={"version": 1, "overall": 5})

    s = make(h, token=TOKEN, user_id="u1")
    assert await s.init_report(report()) == 1
    r = seen[0]
    assert str(r.url) == "http://api.test/v1/reports/idea-one/versions" and r.method == "POST"
    assert r.headers["x-mye-user"] == "u1" and r.headers["authorization"] == f"Bearer {TOKEN}"
    assert json.loads(r.content)["version"] == 1


async def test_http_no_token_no_auth_header():
    seen = []

    def h(req):
        seen.append(req)
        return httpx.Response(201, json={"version": 1})

    await make(h).init_report(report())
    assert "authorization" not in seen[0].headers and seen[0].headers["x-mye-user"] == "local"


async def test_http_init_409_reads_latest():
    def h(req):
        if req.method == "POST":
            return httpx.Response(409, json={"message": "report already initialised; send a patch"})
        assert req.url.path.endswith("/versions/latest")
        return httpx.Response(200, json={"report": {**report(), "version": 4}})

    s = make(h)
    assert await s.init_report(report()) == 4
    assert (await s.read("idea-one"))["version"] == 4


async def test_http_read_bare_body():
    s = make(lambda req: httpx.Response(200, json=report()))
    assert (await s.read("idea-one"))["ideaId"] == "idea-one"


async def test_http_apply_201():
    s = make(lambda req: httpx.Response(201, json={"version": 2}))
    assert await s.apply(patch()) == Applied(ok=True, version=2)


async def test_http_apply_409_retries_with_refreshed_base():
    posts = []

    def h(req):
        if req.method == "GET":
            return httpx.Response(200, json={"report": {"version": 3}})
        posts.append(json.loads(req.content)["baseVersion"])
        if len(posts) == 1:
            return httpx.Response(409, json={"message": "stale"})
        return httpx.Response(201, json={"version": 4})

    p = patch()
    res = await make(h).apply(p)
    assert res.ok and res.version == 4 and posts == [1, 3]
    assert p.base_version == 1


async def test_http_apply_409_twice_is_not_ok():
    def h(req):
        if req.method == "GET":
            return httpx.Response(200, json={"version": 3})
        return httpx.Response(409, json={"message": "stale"})

    res = await make(h).apply(patch())
    assert not res.ok and res.error == "stale"


async def test_http_apply_400_not_ok_truncated():
    s = make(lambda req: httpx.Response(400, json={"message": "x" * 500}))
    res = await s.apply(patch())
    assert not res.ok and res.version == 1 and len(res.error) == 300


async def test_http_5xx_and_transport_raise_without_token():
    s = make(lambda req: httpx.Response(503, text="down"), token=TOKEN)
    with pytest.raises(RuntimeError) as e:
        await s.apply(patch())
    assert TOKEN not in str(e.value)

    def boom(req):
        raise httpx.ConnectError(f"cannot connect {req.headers['authorization']}")

    s = make(boom, token=TOKEN)
    with pytest.raises(RuntimeError) as e2:
        await s.init_report(report())
    assert TOKEN not in str(e2.value) and TOKEN not in repr(e2.value.__cause__)
