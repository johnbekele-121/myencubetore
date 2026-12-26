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


FINDING_OP = {"op": "addFinding", "finding": {
    "id": "f-market-canteens", "persona": "market", "dimension": "market",
    "text": "About 400 canteens exist.",
    "grounding": {"kind": "estimate", "method": "city directory count"}}}
SCORE_OP = {"op": "setScore", "dimension": "market", "score": 7,
            "rationale": "Reachable buyers number in the tens of thousands, matching the band.",
            "evidenceIds": ["f-market-canteens"], "wouldChange": "Fewer buyers in a dataset would lower it."}


async def test_bundle_sink(tmp_path):
    out = tmp_path / "sub" / "b.json"
    s = BundleSink(out)
    assert await s.init_report(report()) == 1
    first = await s.read("idea-one")
    assert first["scoringModel"] == 2 and all(d["assessed"] is False for d in first["dimensions"])
    assert s.assessment["verdict"] == "incomplete" and s.assessment["assessed"] == 0
    bad = await s.apply(patch(base=5))
    assert bad == Applied(ok=False, version=1, error="stale baseVersion")
    ok = await s.apply(patch(ops=[
        {"op": "setThesis", "thesis": "A different thesis here"},
        FINDING_OP, SCORE_OP,
        {"op": "setAssumption", "assumptionId": "A1", "status": "open", "text": "Users will pay"},
    ]))
    assert ok.ok and ok.version == 2 and ok.assessment["assessed"] == 1
    assert (await s.apply(patch(base=2))).version == 3
    state = await s.read("idea-one")
    assert state["thesis"] == "A different thesis here"
    market = next(d for d in state["dimensions"] if d["key"] == "market")
    assert market["score"] == 7 and market["assessed"] is True
    assert market["evidenceIds"] == ["f-market-canteens"]
    b = s.bundle()
    assert b["report"]["version"] == 3 and len(b["patches"]) == 2
    assert b["assessment"]["assessed"] == 1 and b["warnings"] == []
    s.write()
    assert json.loads(out.read_text()) == b
    assert BundleSink().write() is None


async def test_bundle_sink_refuses_what_the_engine_refuses():
    s = BundleSink()
    await s.init_report(report())
    no_rationale = {**SCORE_OP}
    del no_rationale["rationale"]
    res = await s.apply(patch(ops=[FINDING_OP, no_rationale]))
    assert not res.ok and "rationale" in res.error and res.version == 1
    assert (await s.read("idea-one"))["version"] == 1 and s.bundle()["patches"] == []


def make(handler, **kw):
    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    return HttpApiSink("https://api.test", client=client, **kw)


async def test_http_init_and_headers():
    seen = []

    def h(req: httpx.Request):
        seen.append(req)
        return httpx.Response(201, json={"version": 1, "overall": 5})

    s = make(h, token=TOKEN, user_id="u1")
    assert await s.init_report(report()) == 1
    r = seen[0]
    assert str(r.url) == "https://api.test/v1/reports/idea-one/versions" and r.method == "POST"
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


async def _nosleep(_):
    return None


def make2(handler, sleeps=None, **kw):
    async def sl(d):
        if sleeps is not None:
            sleeps.append(d)

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    return HttpApiSink("https://api.test", client=client, sleep=sl, **kw)


async def test_http_apply_retries_then_rejected():
    calls, sleeps = [], []

    def h(req):
        calls.append(1)
        return httpx.Response(503, text="down")

    res = await make2(h, sleeps, token=TOKEN).apply(patch())
    assert not res.ok and res.error == "api unavailable (503)" and TOKEN not in res.error
    assert len(calls) == 3 and sleeps == [0.5, 1.0]


async def test_http_apply_recovers_after_transient():
    n = []

    def h(req):
        n.append(1)
        if len(n) < 3:
            raise httpx.ConnectError("nope")
        return httpx.Response(201, json={"version": 2})

    assert (await make2(h).apply(patch())).ok and len(n) == 3


async def test_http_apply_transport_error_rejected_not_raised():
    def boom(req):
        raise httpx.ConnectError(f"cannot connect {req.headers['authorization']}")

    res = await make2(boom, token=TOKEN).apply(patch())
    assert not res.ok and TOKEN not in res.error and "unavailable" in res.error


async def test_http_init_and_read_raise_after_retries():
    s = make2(lambda req: httpx.Response(502, text="x"), token=TOKEN)
    with pytest.raises(RuntimeError) as e:
        await s.init_report(report())
    assert TOKEN not in str(e.value)
    with pytest.raises(RuntimeError):
        await s.read("idea-one")


async def test_http_500_is_not_retried():
    calls = []

    def h(req):
        calls.append(1)
        return httpx.Response(500, text="x")

    with pytest.raises(RuntimeError):
        await make2(h).init_report(report())
    assert len(calls) == 1


async def test_ensure_idea_existing_never_posts():
    seen = []

    def h(req):
        seen.append((req.method, req.url.path))
        return httpx.Response(200, json={"id": "idea-one", "version": 7})

    await make2(h).ensure_idea("idea-one", "raw text of idea")
    assert seen == [("GET", "/v1/ideas/idea-one")]


async def test_ensure_idea_creates_on_404():
    seen = []

    def h(req):
        seen.append((req.method, req.url.path, req.content))
        if req.method == "GET":
            return httpx.Response(404, json={"message": "no"})
        return httpx.Response(201, json={})

    await make2(h).ensure_idea("idea-one", "raw text of idea")
    assert [x[:2] for x in seen] == [("GET", "/v1/ideas/idea-one"), ("POST", "/v1/ideas")]
    assert json.loads(seen[1][2]) == {"id": "idea-one", "raw": "raw text of idea"}


async def test_ensure_idea_other_error_raises_without_post():
    seen = []

    def h(req):
        seen.append(req.method)
        return httpx.Response(403, json={"message": "no"})

    with pytest.raises(RuntimeError):
        await make2(h).ensure_idea("idea-one", "raw text of idea")
    assert seen == ["GET"]


async def test_bundle_ensure_idea_noop():
    assert await BundleSink().ensure_idea("x", "y") is None


@pytest.mark.parametrize("url", ["http://api.example.com", "http://10.0.0.5:3000", "ftp://x"])
def test_refuses_plain_http_non_loopback(url):
    with pytest.raises(ValueError):
        HttpApiSink(url, token=TOKEN)
    with pytest.raises(ValueError):
        HttpApiSink(url)  # x-mye-user header is identity too


@pytest.mark.parametrize("url", ["http://127.0.0.1:3000", "http://localhost:3000/", "http://[::1]:3000",
                                 "https://api.example.com"])
def test_allows_loopback_and_https(url):
    HttpApiSink(url, token=TOKEN)


def cited(fid, ids):
    return {"op": "addFinding", "finding": {"id": fid, "persona": "market", "text": "Cited finding.",
                                            "grounding": {"kind": "cited", "sourceIds": ids}}}


SRC = {"op": "addSource", "source": {"id": 1, "title": "T", "publisher": "P", "kind": "docs",
                                     "url": "https://e.example/a"}}


async def test_bundle_rejects_unknown_source():
    s = BundleSink()
    await s.init_report(report())
    res = await s.apply(patch(ops=[cited("F1", [3])]))
    assert not res.ok and "unknown source" in res.error and res.version == 1
    assert (await s.apply(patch(ops=[SRC, cited("F1", [1])]))).ok


async def test_bundle_rejects_duplicate_finding_id():
    s = BundleSink()
    await s.init_report(report())
    est = {"op": "addFinding", "finding": {"id": "F1", "persona": "market", "text": "x finding",
                                           "grounding": {"kind": "estimate", "method": "rough sizing"}}}
    assert (await s.apply(patch(ops=[est]))).ok
    res = await s.apply(patch(base=2, ops=[est]))
    assert not res.ok and "duplicate" in res.error
    assert s.view.version == 2 and len(s.bundle()["patches"]) == 1


async def test_bundle_rejects_unknown_dimension_and_textless_assumption():
    s = BundleSink()
    await s.init_report(report())
    r1 = await s.apply(patch(ops=[{"op": "setScore", "dimension": "nope", "score": 3}]))
    r2 = await s.apply(patch(ops=[{"op": "adjustScore", "dimension": "nope", "delta": 1, "evidence": "e"}]))
    r3 = await s.apply(patch(ops=[{"op": "setAssumption", "assumptionId": "A9", "status": "open"}]))
    assert not r1.ok and "unknown dimension" in r1.error
    assert not r2.ok and not r3.ok and "needs text" in r3.error
    assert s.view.version == 1


async def test_http_ensure_idea_treats_concurrent_create_as_success():
    calls = []

    def handler(req: httpx.Request) -> httpx.Response:
        calls.append((req.method, req.url.path))
        if req.method == "GET":
            return httpx.Response(404, json={"error": "idea not found"})
        return httpx.Response(409, json={"error": "idea exists"})

    await make(handler).ensure_idea("idea-abc", "Surplus restaurant meals for night-shift workers")
    assert calls == [("GET", "/v1/ideas/idea-abc"), ("POST", "/v1/ideas")]


async def test_default_sink_client_ignores_proxy_env(monkeypatch):
    from mye_agents.llm.http import aclose_shared, loopback_shared_client, shared_client

    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:9")
    monkeypatch.setenv("ALL_PROXY", "http://127.0.0.1:9")
    try:
        sink = HttpApiSink("http://127.0.0.1:4500", token="fake-token-0000")  # noqa: S106
        internal = sink._http()
        assert internal._trust_env is False
        assert not [m for m in internal._mounts.values() if m is not None]
        assert internal is not shared_client()
        assert shared_client()._trust_env is True
        assert loopback_shared_client() is internal
    finally:
        await aclose_shared()
