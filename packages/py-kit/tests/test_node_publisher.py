import asyncio
import json

import httpx
from mye_kit.events import NodeEventPublisher

TOKEN = "fake-token-0000000000000000000000000000"  # noqa: S105
URL = "http://127.0.0.1:4500"


class Server:
    def __init__(self, fail: int = 0):
        self.posts: list[httpx.Request] = []
        self.fail = fail

    def __call__(self, req: httpx.Request) -> httpx.Response:
        if self.fail > 0:
            self.fail -= 1
            raise httpx.ConnectError("down")
        self.posts.append(req)
        return httpx.Response(200, json={"ok": True})

    def batches(self) -> list[list[dict]]:
        return [json.loads(r.content)["events"] for r in self.posts]


class PickyServer(Server):
    """Rejects (status) any batch containing an event whose text == 'bad'."""

    def __init__(self, status=422):
        super().__init__()
        self.status = status
        self.attempts = 0

    def __call__(self, req):
        self.attempts += 1
        evs = json.loads(req.content)["events"]
        if any(e.get("text") == "bad" for e in evs):
            return httpx.Response(self.status)
        self.posts.append(req)
        return httpx.Response(200)


def make(server: Server, **kw) -> NodeEventPublisher:
    client = httpx.AsyncClient(transport=httpx.MockTransport(server))
    return NodeEventPublisher(URL, TOKEN, client=client, **kw)


async def test_batches_many_publishes_into_one_post_with_auth():
    srv = Server()
    pub = make(srv)
    for i in range(20):
        pub.publish("r1", "text.delta", agentId="a", text=str(i))
    await pub.flush()
    assert len(srv.posts) == 1 and len(srv.batches()[0]) == 20
    req = srv.posts[0]
    assert str(req.url) == f"{URL}/internal/events"
    assert req.headers["authorization"] == f"Bearer {TOKEN}"
    assert [e["seq"] for e in srv.batches()[0]] == list(range(20))


async def test_splits_at_500():
    srv = Server()
    pub = make(srv, max_queue=10_000)
    for _ in range(1200):
        pub.publish("r1", "text.delta", agentId="a", text="x")
    await pub.flush()
    assert [len(b) for b in srv.batches()] == [500, 500, 200]


async def test_lifecycle_event_flushes_immediately():
    srv = Server()
    pub = make(srv, flush_interval=30)
    await pub.start()
    pub.publish("r1", "text.delta", agentId="a", text="hi")
    pub.publish("r1", "agent.done", agentId="a")
    for _ in range(100):
        if srv.posts:
            break
        await asyncio.sleep(0.01)
    assert srv.posts and [e["type"] for e in srv.batches()[0]] == ["text.delta", "agent.done"]
    await pub.aclose()


async def test_periodic_flush():
    srv = Server()
    pub = make(srv, flush_interval=0.01)
    await pub.start()
    pub.publish("r1", "text.delta", agentId="a", text="hi")
    for _ in range(100):
        if srv.posts:
            break
        await asyncio.sleep(0.01)
    assert len(srv.posts) == 1
    await pub.aclose()


async def test_backpressure_drops_only_text_delta_oldest_first():
    srv = Server()
    pub = make(srv, max_queue=5)
    pub.publish("r1", "run.started")
    for i in range(10):
        pub.publish("r1", "text.delta", agentId="a", text=str(i))
    pub.publish("r1", "agent.done", agentId="a")
    pub.publish("r1", "run.done")
    assert pub.dropped == 8
    await pub.flush()
    evs = srv.batches()[0]
    assert [e["type"] for e in evs] == ["run.started", "text.delta", "text.delta", "agent.done", "run.done"]
    assert [e["text"] for e in evs if e["type"] == "text.delta"] == ["8", "9"]


async def test_non_delta_events_never_dropped_beyond_max_queue():
    srv = Server()
    pub = make(srv, max_queue=3)
    for _ in range(10):
        pub.publish("r1", "agent.started", agentId="a")
    assert pub.dropped == 0
    await pub.flush()
    assert sum(len(b) for b in srv.batches()) == 10


async def test_network_failure_retries_then_retains_and_resends():
    srv = Server(fail=3)
    pub = make(srv)
    pub.publish("r1", "run.started")
    await pub.flush()  # 3 failures: all retries used, nothing delivered, no raise
    assert srv.posts == []
    await pub.flush()
    assert len(srv.batches()) == 1 and srv.batches()[0][0]["type"] == "run.started"


async def test_retry_succeeds_within_attempts():
    srv = Server(fail=2)
    pub = make(srv)
    pub.publish("r1", "run.started")
    await pub.flush()
    assert len(srv.posts) == 1


async def test_retained_events_capped_with_same_drop_rule():
    srv = Server(fail=10**6)
    pub = make(srv, max_queue=4)
    for i in range(10):
        pub.publish("r1", "text.delta", agentId="a", text=str(i))
    await pub.flush()
    assert pub.dropped >= 6 and len(pub._queue) <= 4


async def test_redaction_applied():
    srv = Server()
    pub = make(srv)
    ev = pub.publish("r1", "text.delta", agentId="a", text="key sk-ant-api03-aaaaaaaaaaaa")
    await pub.flush()
    body = srv.posts[0].content.decode()
    assert "sk-ant" not in body and "sk-ant" not in json.dumps(ev)


async def test_aclose_flushes_and_keeps_injected_client_open():
    srv = Server()
    pub = make(srv, flush_interval=30)
    await pub.start()
    pub.publish("r1", "text.delta", agentId="a", text="bye")
    await pub.aclose()
    assert len(srv.posts) == 1
    assert not pub._client.is_closed
    await pub._client.aclose()


async def test_publish_without_start_never_raises_on_unknown_loop():
    pub = make(Server())
    pub.publish("r1", "agent.started", agentId="a")  # no flusher running: just queues


import logging  # noqa: E402

import pytest  # noqa: E402


@pytest.mark.parametrize("status", [400, 413, 422])
async def test_deterministic_4xx_splits_and_drops_only_bad_event(status, caplog):
    srv = PickyServer(status)
    pub = make(srv)
    for i in range(7):
        pub.publish("r1", "text.delta", agentId="a", text="bad" if i == 4 else str(i))
    pub.publish("r1", "run.done")
    with caplog.at_level(logging.WARNING, logger="mye_kit.events"):
        await pub.flush()
    sent = [e for b in srv.batches() for e in b]
    assert [e["seq"] for e in sent] == [0, 1, 2, 3, 5, 6, 7]  # run.done delivered
    assert pub.rejected == 1 and pub._queue == []
    msgs = " ".join(r.getMessage() for r in caplog.records)
    assert "text.delta" in msgs and "seq=4" in msgs and "bad" not in msgs.replace("bad request", "")


async def test_5xx_is_retried_not_dropped():
    class Flaky(Server):
        def __call__(self, req):
            if self.fail > 0:
                self.fail -= 1
                return httpx.Response(503)
            return super().__call__(req)

    srv = Flaky(fail=3)
    pub = make(srv)
    pub.publish("r1", "run.started")
    await pub.flush()
    assert srv.posts == [] and pub.rejected == 0
    await pub.flush()
    assert len(srv.batches()) == 1


async def test_401_stops_sending_logs_once_and_drops(caplog):
    class Deny(Server):
        def __call__(self, req):
            self.posts.append(req)
            return httpx.Response(401)

    srv = Deny()
    pub = make(srv)
    pub.publish("r1", "run.started")
    pub.publish("r1", "agent.started", agentId="a")
    with caplog.at_level(logging.ERROR, logger="mye_kit.events"):
        await pub.flush()
        pub.publish("r1", "run.done")
        await pub.flush()
        await pub.flush()
    assert len(srv.posts) == 1  # no further sends
    assert [r.getMessage() for r in caplog.records].count("internal token rejected; dropping events") == 1
    assert pub._queue == [] and pub.rejected == 3


async def test_queue_hard_bound_drops_oldest_non_lifecycle():
    srv = Server(fail=10**6)
    pub = make(srv, max_queue=4)
    pub.publish("r1", "run.started")
    for i in range(10):
        pub.publish("r1", "text.delta", agentId="a", text=str(i))
    pub.publish("r1", "run.done")
    assert len(pub._queue) <= 4
    assert {e["type"] for e in pub._queue} >= {"run.started", "run.done"}


async def test_non_lifecycle_non_delta_events_dropped_past_bound():
    from mye_kit.contracts import EVENT_TYPES

    other = next(t for t in sorted(EVENT_TYPES) if t not in {"text.delta", "agent.started", "agent.done",
                                                            "run.started", "run.done", "run.error"})
    srv = Server(fail=10**6)
    pub = make(srv, max_queue=3)
    pub.publish("r1", "run.started")
    for _ in range(8):
        pub._queue.append(pub.make("r1", other, {}))
        with pub._qlock:
            pub._trim()
    pub.publish("r1", "run.done")
    assert len(pub._queue) <= 3 and pub.dropped >= 6
    assert pub._queue[0]["type"] == "run.started" and pub._queue[-1]["type"] == "run.done"


async def test_seq_state_pruned_after_terminal_sent():
    srv = Server()
    pub = make(srv)
    pub.publish("r1", "run.started")
    pub.publish("r2", "run.started")
    pub.publish("r1", "run.done")
    assert "r1" in pub._seq
    await pub.flush()
    assert "r1" not in pub._seq and "r2" in pub._seq


async def test_localbus_files_private(tmp_path):
    import os
    import stat

    from mye_kit.events import LocalBus

    bus = LocalBus(tmp_path / "root")
    bus.publish("r1", "run.started")
    d = tmp_path / "root" / "events"
    assert stat.S_IMODE(os.stat(d).st_mode) == 0o700
    assert stat.S_IMODE(os.stat(d / "r1.jsonl").st_mode) == 0o600


def test_rejects_non_loopback_or_non_http_api_url():
    import pytest

    for bad in ("http://node.test", "https://127.0.0.1:4500", "http://169.254.169.254", "ftp://localhost"):
        with pytest.raises(ValueError):
            NodeEventPublisher(bad, TOKEN)
    NodeEventPublisher("http://localhost:4500", TOKEN)


async def test_default_client_ignores_proxy_env(monkeypatch):
    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:9")
    monkeypatch.setenv("ALL_PROXY", "http://127.0.0.1:9")
    pub = NodeEventPublisher(URL, TOKEN)
    await pub.start()
    try:
        client = pub._client
        assert client is not None
        proxied = [m for m in client._mounts.values() if m is not None]
        assert proxied == []
        assert client._trust_env is False
    finally:
        await pub.aclose()
