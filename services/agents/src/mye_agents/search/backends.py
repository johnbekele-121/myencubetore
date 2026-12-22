"""Search backends implementing tools.registry.Search.

`key_resolver` is a zero-arg factory returning a context manager that yields the plaintext key
(e.g. `lambda: vault.resolve(user, SEARCH_KEY_NAME)`), so plaintext only exists while the request is built.
Results are candidates `{title, url, snippet}`: personas must `fetch_source` before they can `cite`.

OpenAI-protocol native search (Responses `web_search` / chat-completions search models) is not implemented:
vendor shapes differ and the router has no stable capability flag for it; such providers use brave/tavily.
"""

from __future__ import annotations

import json
import logging
from collections.abc import Callable, Mapping
from contextlib import AbstractContextManager
from typing import Any
from urllib.parse import urlsplit, urlunsplit

import httpx
from mye_kit.redact import redact

from ..llm.http import shared_client
from ..tools.registry import Search
from .errors import FetchError

KeyResolver = Callable[[], AbstractContextManager[str]]
_log = logging.getLogger(__name__)
_TIMEOUT = 10.0
_NATIVE_TIMEOUT = 30.0  # a server-side search turn is slow
_MAX_BODY = 1_000_000  # cap on vendor response bodies (bytes, as decoded by httpx)
_MAX_ROWS = 50
_NATIVE_FALLBACK_STATUS = (400, 403, 404)  # feature not available on this endpoint/proxy/model
BRAVE_URL = "https://api.search.brave.com/res/v1/web/search"
TAVILY_URL = "https://api.tavily.com/search"
OFF_NOTE = "web search is off: findings must be grounded as estimates"


def _clamp(n: int) -> int:
    return max(1, min(10, int(n)))


def _clean_url(url: str) -> str | None:
    try:
        p = urlsplit(url.strip())
    except ValueError:
        return None
    if p.scheme not in ("http", "https") or not p.hostname or p.username or p.password:
        return None
    return urlunsplit((p.scheme, p.netloc.lower(), p.path or "/", p.query, ""))


def normalise_results(items: list[dict[str, Any]], max_results: int) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    seen: set[str] = set()
    for it in items:
        url = _clean_url(str(it.get("url") or ""))
        if url is None or url.rstrip("/") in seen:
            continue
        seen.add(url.rstrip("/"))
        out.append({"title": " ".join(str(it.get("title") or "").split())[:200], "url": url,
                    "snippet": " ".join(str(it.get("snippet") or "").split())[:500]})
        if len(out) >= max_results:
            break
    return out


def _fail(name: str, exc: Exception) -> FetchError:
    status: int | None = None
    if isinstance(exc, httpx.HTTPStatusError):
        code = status = exc.response.status_code
        msg = "search key rejected" if code in (401, 403) else f"search backend HTTP {code}"
    elif isinstance(exc, httpx.TimeoutException):
        msg = "search backend timed out"
    elif isinstance(exc, KeyError):
        msg = "no search key configured"
    else:
        msg = f"search backend error ({type(exc).__name__})"
    _log.warning("%s search failed: %s", name, redact(msg))
    return FetchError(msg, status)


async def _json_capped(client: httpx.AsyncClient, method: str, url: str, **kw: Any) -> Any:
    """Send, check the status, then read at most _MAX_BODY bytes and parse JSON."""
    async with client.stream(method, url, **kw) as r:
        r.raise_for_status()
        body = bytearray()
        async for chunk in r.aiter_bytes():
            body += chunk
            if len(body) > _MAX_BODY:
                raise FetchError("search response too large")
    return json.loads(bytes(body))


class _Base:
    name = "base"

    def __init__(self, key_resolver: KeyResolver, client: httpx.AsyncClient | None = None) -> None:
        self._key = key_resolver
        self._client = client

    def _http(self) -> httpx.AsyncClient:
        return self._client or shared_client()


class BraveSearch(_Base):
    name = "brave"

    async def search(self, query: str, max_results: int) -> list[dict[str, str]]:
        n = _clamp(max_results)
        try:
            with self._key() as key:
                data = await _json_capped(
                    self._http(), "GET", BRAVE_URL, params={"q": query, "count": min(20, n * 2)},
                    headers={"X-Subscription-Token": key, "Accept": "application/json"}, timeout=_TIMEOUT)
            rows = ((data.get("web") or {}).get("results") or [])[:_MAX_ROWS]
        except FetchError:
            raise
        except Exception as e:
            raise _fail(self.name, e) from None
        mapped = [{"title": x.get("title"), "url": x.get("url"), "snippet": x.get("description")}
                  for x in rows]
        return normalise_results(mapped, n)


class TavilySearch(_Base):
    name = "tavily"

    async def search(self, query: str, max_results: int) -> list[dict[str, str]]:
        n = _clamp(max_results)
        try:
            with self._key() as key:
                data = await _json_capped(
                    self._http(), "POST", TAVILY_URL,
                    json={"query": query, "max_results": n, "search_depth": "basic"},
                    headers={"Authorization": f"Bearer {key}"}, timeout=_TIMEOUT)
            rows = (data.get("results") or [])[:_MAX_ROWS]
        except FetchError:
            raise
        except Exception as e:
            raise _fail(self.name, e) from None
        return normalise_results(
            [{"title": x.get("title"), "url": x.get("url"), "snippet": x.get("content")} for x in rows], n)


class AnthropicNativeSearch(_Base):
    """Anthropic server-side `web_search` through the Messages API.

    The URL rule matches llm/anthropic.py (a trailing /v1 on the base is not doubled) and the provider's
    custom headers are forwarded. The call costs tokens: `precheck` runs before it (raises the router's
    BudgetExceeded when the daily budget is spent) and `on_usage(total_tokens)` after it. When the endpoint
    rejects the feature (400/403/404: proxy, model or org without web search) the instance permanently
    delegates to `fallback` (a key backend, else OffSearch), logging one warning.
    """

    name = "native"

    def __init__(self, base_url: str, key_resolver: KeyResolver, model: str,
                 client: httpx.AsyncClient | None = None, *, headers: Mapping[str, str] | None = None,
                 precheck: Callable[[], None] | None = None, on_usage: Callable[[int], None] | None = None,
                 fallback: Search | None = None, disabled: bool = False,
                 on_disable: Callable[[], None] | None = None) -> None:
        super().__init__(key_resolver, client)
        base = base_url.rstrip("/")
        self._base = base[:-3] if base.endswith("/v1") else base
        self._model = model
        self._headers: Mapping[str, str] = headers if headers is not None else {}  # lazy: read per request
        self._precheck = precheck
        self._on_usage = on_usage
        self._fallback = fallback if fallback is not None else OffSearch()
        self._disabled = disabled
        self._on_disable = on_disable

    @property
    def note(self) -> str | None:
        return getattr(self._fallback, "note", None) if self._disabled else None

    @property
    def disabled(self) -> bool:
        return self._disabled

    async def search(self, query: str, max_results: int) -> list[dict[str, str]]:
        if self._disabled:
            return await self._fallback.search(query, max_results)
        n = _clamp(max_results)
        if self._precheck is not None:
            self._precheck()  # BudgetExceeded propagates
        body = {"model": self._model, "max_tokens": 256,
                "messages": [{"role": "user", "content": f"Search the web for: {query}"}],
                "tools": [{"type": "web_search_20250305", "name": "web_search", "max_uses": 1}]}
        try:
            with self._key() as key:
                h = {"anthropic-version": "2023-06-01", "content-type": "application/json", **self._headers,
                     "x-api-key": key}
                data = await _json_capped(self._http(), "POST", f"{self._base}/v1/messages", json=body,
                                          headers=h, timeout=_NATIVE_TIMEOUT)
            blocks = data.get("content") or []
        except FetchError:
            raise
        except Exception as e:
            err = _fail(self.name, e)
            if err.status in _NATIVE_FALLBACK_STATUS:
                self._disabled = True
                if self._on_disable is not None:
                    self._on_disable()
                _log.warning("native web search is not available on this endpoint (HTTP %s); "
                             "falling back to %s", err.status, getattr(self._fallback, "name", "off"))
                return await self._fallback.search(query, max_results)
            raise err from None
        usage = data.get("usage") if isinstance(data, dict) else None
        if self._on_usage is not None and isinstance(usage, dict):
            total = sum(v for k, v in usage.items()
                        if k in ("input_tokens", "output_tokens", "cache_creation_input_tokens",
                                 "cache_read_input_tokens") and isinstance(v, int))
            self._on_usage(total)
        rows: list[dict[str, Any]] = []
        for b in blocks:
            if b.get("type") == "web_search_tool_result" and isinstance(b.get("content"), list):
                rows += [{"title": x.get("title"), "url": x.get("url"), "snippet": x.get("snippet") or ""}
                         for x in b["content"] if x.get("type") == "web_search_result"][:_MAX_ROWS]
        return normalise_results(rows, n)


class OffSearch:
    name = "off"
    note = OFF_NOTE

    async def search(self, query: str, max_results: int) -> list[dict[str, str]]:
        return []
