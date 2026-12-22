from __future__ import annotations

import json

import httpx
import pytest
from mye_kit.contracts import ProviderWrite
from settings_fakes import KEY, FakeVault, make_service, provider_body

U = "u1"


def sse_a(*events):
    return "".join(f"event: {n}\ndata: {json.dumps(d)}\n\n" for n, d in events).encode()


A_OK = sse_a(
    ("message_start", {"type": "message_start", "message": {"id": "m", "model": "c", "usage": {
        "input_tokens": 3, "output_tokens": 1}}}),
    ("message_delta", {"type": "message_delta", "delta": {"stop_reason": "end_turn"},
                       "usage": {"output_tokens": 2}}),
    ("message_stop", {"type": "message_stop"}))


def sse_o(*chunks):
    return ("".join(f"data: {json.dumps(c)}\n\n" for c in chunks) + "data: [DONE]\n\n").encode()


O_OK = sse_o({"model": "m", "choices": [{"index": 0, "delta": {"content": "ok"}, "finish_reason": None}]},
             {"model": "m", "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
              "usage": {"prompt_tokens": 3, "completion_tokens": 1}})


def service(handler, protocol="openai", base=None):
    calls: list[httpx.Request] = []

    def rec(req):
        calls.append(req)
        return handler(req)

    client = httpx.AsyncClient(transport=httpx.MockTransport(rec))
    svc = make_service(vault=FakeVault(), client=client)
    base = base or ("https://api.example.test/v1" if protocol == "openai" else "https://api.example.test")
    body = provider_body("prov", protocol=protocol, baseUrl=base, apiKey=KEY,
                         models=[{"id": "m-1", "tools": "unknown", "streaming": False,
                                  "priceIn": 1.5, "priceOut": 2.5}])
    svc.upsert_provider(U, ProviderWrite.model_validate(body), create=True)
    return svc, calls


def stream(ok_body, reject_tools=False):
    def h(req):
        if req.method == "GET":
            return httpx.Response(200, json={"data": [{"id": "m-1"}, {"id": "m-2"}]})
        body = json.loads(req.content)
        if reject_tools and body.get("tools"):
            return httpx.Response(400, json={"error": {"message": "tools not supported"}})
        return httpx.Response(200, content=ok_body, headers={"content-type": "text/event-stream"})
    return h


async def test_openai_native_tools_and_streaming_saved():
    svc, calls = service(stream(O_OK))
    r = await svc.test_provider(U, "prov")
    assert r.ok and r.error is None
    by = {m.id: m for m in r.models}
    assert by["m-1"].tools == "native" and by["m-1"].streaming and by["m-2"].tools == "unknown"
    gets = [c for c in calls if c.method == "GET"]
    assert str(gets[0].url) == "https://api.example.test/v1/models"
    assert gets[0].headers["authorization"] == f"Bearer {KEY}"
    assert any(b"tools" in c.content for c in calls if c.method == "POST")
    p = svc.load(U).providers[0]
    assert p.status.ok and {m.id for m in p.models} == {"m-1", "m-2"}
    m1 = next(m for m in p.models if m.id == "m-1")
    assert (m1.price_in, m1.price_out) == (1.5, 2.5)  # user-entered prices kept


async def test_openai_json_tools_when_tools_rejected():
    svc, _ = service(stream(O_OK, reject_tools=True))
    r = await svc.test_provider(U, "prov")
    assert r.ok and {m.id: m for m in r.models}["m-1"].tools == "json"
    assert svc.provider_configs(U)[0].tool_mode == "json"  # auto -> json shim


async def test_anthropic_headers_and_native():
    svc, calls = service(stream(A_OK), protocol="anthropic")
    r = await svc.test_provider(U, "prov")
    assert r.ok and {m.id: m for m in r.models}["m-1"].tools == "native"
    g = calls[0]
    assert str(g.url).startswith("https://api.example.test/v1/models")
    assert g.headers["x-api-key"] == KEY and "anthropic-version" in g.headers


async def test_streaming_unsupported():
    def h(req):
        if req.method == "GET":
            return httpx.Response(200, json={"data": [{"id": "m-1"}]})
        return httpx.Response(400, json={"error": {"message": "stream not allowed"}})
    svc, _ = service(h)
    r = await svc.test_provider(U, "prov")
    assert r.ok and r.models[0].streaming is False and r.models[0].tools == "unknown"


async def test_401_maps_to_auth_and_never_echoes_key():
    def h(req):
        return httpx.Response(401, json={"error": {"message": f"Incorrect API key provided: {KEY}"}})
    svc, _ = service(h)
    r = await svc.test_provider(U, "prov")
    assert not r.ok and r.error.code == "auth"
    p = svc.load(U).providers[0]
    assert p.status and not p.status.ok
    dump = r.model_dump_json() + p.status.model_dump_json()
    assert KEY not in dump and "api.example.test" not in dump


async def test_provider_error_body_with_key_is_not_copied():
    def h(req):
        if req.method == "GET":
            return httpx.Response(200, json={"data": [{"id": "m-1"}]})
        return httpx.Response(500, json={"error": {"message": f"boom {KEY} Bearer {KEY}"}})
    svc, _ = service(h)
    r = await svc.test_provider(U, "prov")
    assert not r.ok and KEY not in r.model_dump_json()
    assert KEY not in svc.load(U).model_dump_json()


async def test_timeout_maps_to_timeout():
    def h(req):
        raise httpx.ReadTimeout("slow", request=req)
    for proto in ("openai", "anthropic"):
        svc, _ = service(h, protocol=proto)
        r = await svc.test_provider(U, "prov")
        assert not r.ok and r.error.code == "timeout"


async def test_connect_error_maps_to_network():
    def h(req):
        raise httpx.ConnectError("refused", request=req)
    svc, _ = service(h)
    assert (await svc.test_provider(U, "prov")).error.code == "network"


async def test_404_not_found_and_bad_json_protocol():
    svc, _ = service(lambda r: httpx.Response(404, json={"error": "nope"}))
    assert (await svc.test_provider(U, "prov")).error.code == "not_found"
    svc, _ = service(lambda r: httpx.Response(200, content=b"<html>"))
    assert (await svc.test_provider(U, "prov")).error.code == "protocol"


async def test_unknown_provider_404():
    from mye_agents.settings import SettingsError

    svc, _ = service(stream(O_OK))
    with pytest.raises(SettingsError) as e:
        await svc.test_provider(U, "ghost")
    assert e.value.status == 404
