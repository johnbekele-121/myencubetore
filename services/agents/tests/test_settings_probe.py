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


A_TOOL = sse_a(
    ("message_start", {"type": "message_start", "message": {"id": "m", "model": "c", "usage": {
        "input_tokens": 3, "output_tokens": 1}}}),
    ("content_block_start", {"type": "content_block_start", "index": 0,
                             "content_block": {"type": "tool_use", "id": "t1", "name": "ping", "input": {}}}),
    ("content_block_delta", {"type": "content_block_delta", "index": 0,
                             "delta": {"type": "input_json_delta", "partial_json": "{}"}}),
    ("content_block_stop", {"type": "content_block_stop", "index": 0}),
    ("message_delta", {"type": "message_delta", "delta": {"stop_reason": "tool_use"},
                       "usage": {"output_tokens": 2}}),
    ("message_stop", {"type": "message_stop"}))

O_TOOL = sse_o(
    {"model": "m", "choices": [{"index": 0, "delta": {"tool_calls": [
        {"index": 0, "id": "c1", "type": "function", "function": {"name": "ping", "arguments": "{}"}}]},
        "finish_reason": None}]},
    {"model": "m", "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}],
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


def stream(ok_body, reject_tools=False, tool_body=None):
    def h(req):
        if req.method == "GET":
            return httpx.Response(200, json={"data": [{"id": "m-1"}, {"id": "m-2"}]})
        body = json.loads(req.content)
        if reject_tools and body.get("tools"):
            return httpx.Response(400, json={"error": {"message": "tools not supported"}})
        out = tool_body if (tool_body is not None and body.get("tools")) else ok_body
        return httpx.Response(200, content=out, headers={"content-type": "text/event-stream"})
    return h


async def test_openai_native_tools_and_streaming_saved():
    svc, calls = service(stream(O_OK, tool_body=O_TOOL))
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
    svc, calls = service(stream(A_OK, tool_body=A_TOOL), protocol="anthropic")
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


async def test_tools_ignored_by_server_stays_unknown():
    svc, _ = service(stream(O_OK))  # accepts `tools` but never calls the tool
    r = await svc.test_provider(U, "prov")
    assert r.ok and {m.id: m for m in r.models}["m-1"].tools == "unknown"


async def test_unrelated_400_on_tools_request_is_not_json():
    def h(req):
        if req.method == "GET":
            return httpx.Response(200, json={"data": [{"id": "m-1"}]})
        if json.loads(req.content).get("tools"):
            return httpx.Response(400, json={"error": {"message": "max_tokens too small"}})
        return httpx.Response(200, content=O_OK, headers={"content-type": "text/event-stream"})
    svc, _ = service(h)
    assert (await svc.test_provider(U, "prov")).models[0].tools == "unknown"


@pytest.mark.parametrize("status", [404, 405, 501])
async def test_models_listing_missing_falls_back_to_configured_model(status):
    def h(req):
        if req.method == "GET":
            return httpx.Response(status, json={"error": "nope"})
        return httpx.Response(200, content=O_OK, headers={"content-type": "text/event-stream"})
    svc, calls = service(h)
    r = await svc.test_provider(U, "prov")
    assert r.ok and [m.id for m in r.models] == ["m-1"] and r.models[0].streaming
    assert json.loads(calls[-1].content)["model"] == "m-1"


async def test_models_listing_missing_and_no_model_is_an_error():
    calls = []

    def h(req):
        calls.append(req)
        return httpx.Response(404, json={})
    client = httpx.AsyncClient(transport=httpx.MockTransport(h))
    svc = make_service(vault=FakeVault(), client=client)
    svc.upsert_provider(U, ProviderWrite.model_validate(provider_body("prov")), create=True)
    r = await svc.test_provider(U, "prov")
    assert not r.ok and "model" in r.error.message and len(calls) == 1


@pytest.mark.parametrize("protocol", ["openai", "anthropic"])
async def test_invalid_json_models_listing_is_protocol_error(protocol):
    svc, _ = service(lambda r: httpx.Response(200, content=b"<html>"), protocol=protocol)
    r = await svc.test_provider(U, "prov")
    assert not r.ok and r.error.code == "protocol"
    svc, _ = service(lambda r: httpx.Response(200, json=[1, 2]), protocol="anthropic")
    assert (await svc.test_provider(U, "prov")).error.code == "protocol"


async def test_non_chat_models_are_skipped_when_picking():
    picked = []

    def h(req):
        if req.method == "GET":
            return httpx.Response(200, json={"data": [
                {"id": "text-embedding-3"}, {"id": "whisper-1"}, {"id": "tts-1"}, {"id": "dall-e-3"},
                {"id": "omni-moderation"}, {"id": "gpt-image-1"}, {"id": "real-chat"}]})
        picked.append(json.loads(req.content)["model"])
        return httpx.Response(200, content=O_OK, headers={"content-type": "text/event-stream"})
    svc, _ = service(h)
    entry = {**svc._saved_providers(U)[0], "models": []}  # nothing preferred is listed
    svc._save(U, "providers", [entry])
    r = await svc.test_provider(U, "prov")
    assert r.ok and picked and set(picked) == {"real-chat"}


async def test_listing_ids_are_sanitised():
    def h(req):
        if req.method == "GET":
            return httpx.Response(200, json={"data": [
                {"id": "ok-model"}, {"id": "bad\nid"}, {"id": "x" * 500}, {"id": "\x1b[31mred"}, {"id": ""}]})
        return httpx.Response(200, content=O_OK, headers={"content-type": "text/event-stream"})
    svc, _ = service(h)
    r = await svc.test_provider(U, "prov")
    assert [m.id for m in r.models if m.id != "m-1"] == ["ok-model"]


async def test_user_entered_models_survive_probe_merge():
    svc, _ = service(stream(O_OK))  # endpoint lists m-1 and m-2; the user also entered m-custom
    entry = svc._saved_providers(U)[0]
    entry["models"].append({"id": "m-custom", "tools": "unknown", "streaming": False, "priceIn": 1.0})
    svc._save(U, "providers", [entry])
    await svc.test_provider(U, "prov")
    ids = {m.id for m in svc.load(U).providers[0].models}
    assert ids == {"m-1", "m-2", "m-custom"}


async def test_total_time_is_bounded(monkeypatch):
    import asyncio

    from mye_agents.settings import probe as probe_mod
    from mye_agents.settings import service as service_mod

    async def slow(req):
        await asyncio.sleep(5)
        return httpx.Response(200, json={"data": []})
    monkeypatch.setattr(probe_mod, "PROBE_TOTAL_S", 0.2)
    svc, _ = service(slow)
    r = await asyncio.wait_for(svc.test_provider(U, "prov"), 2)
    assert not r.ok and r.error.code == "timeout"
    monkeypatch.setattr(probe_mod, "PROBE_TOTAL_S", 60)
    monkeypatch.setattr(service_mod, "TEST_TOTAL_S", 0.2)
    r = await asyncio.wait_for(svc.test_provider(U, "prov"), 2)
    assert not r.ok and r.error.code == "timeout"
    assert probe_mod.PROBE_TOTAL_S == 60 and service_mod.TEST_TOTAL_S == 0.2


def test_endpoint_bounds_are_18s_and_16s():
    from mye_agents.settings import probe as probe_mod
    from mye_agents.settings import service as service_mod
    assert service_mod.TEST_TOTAL_S == 18.0 and probe_mod.PROBE_TOTAL_S < service_mod.TEST_TOTAL_S


async def test_probe_never_sends_old_key_to_a_new_url():
    from mye_agents.settings import SettingsError

    svc, calls = service(stream(O_OK))
    with pytest.raises(SettingsError):
        svc.upsert_provider(U, ProviderWrite.model_validate(
            provider_body("prov", baseUrl="https://attacker.test/v1")), create=False)
    await svc.test_provider(U, "prov")
    assert calls and all(c.url.host == "api.example.test" for c in calls)
    # with a new key the new URL gets only the new key
    new_key = "sk-test-1111111111111111"
    svc.upsert_provider(U, ProviderWrite.model_validate(
        provider_body("prov", baseUrl="https://other.test/v1", apiKey=new_key)), create=False)
    calls.clear()
    await svc.test_provider(U, "prov")
    assert calls and all(c.url.host == "other.test" for c in calls)
    assert all(KEY not in c.headers.get("authorization", "") for c in calls)


async def test_probe_refuses_metadata_destination_for_env_provider():
    from mye_agents.settings import SettingsError

    calls = []
    client = httpx.AsyncClient(
        transport=httpx.MockTransport(lambda r: calls.append(r) or httpx.Response(200)))
    svc = make_service(env={"OPENAI_API_KEY": "sk-test-0000000000000000",
                            "OPENAI_BASE_URL": "http://169.254.169.254/v1"}, client=client)
    with pytest.raises(SettingsError) as e:
        await svc.test_provider(U, "openai")
    assert e.value.status == 422 and not calls


async def test_env_provider_can_be_tested_without_saving():
    client = httpx.AsyncClient(transport=httpx.MockTransport(stream(O_OK, tool_body=O_TOOL)))
    svc = make_service(env={"OPENAI_API_KEY": "sk-test-0000000000000000"}, client=client)
    r = await svc.test_provider(U, "openai")
    assert r.ok and svc._saved_providers(U) == []
