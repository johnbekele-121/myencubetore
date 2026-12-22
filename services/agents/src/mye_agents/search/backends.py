"""Search backends implementing tools.registry.Search.

`key_resolver` is a zero-arg factory returning a context manager that yields the plaintext key
(e.g. `lambda: vault.resolve(user, SEARCH_KEY_NAME)`), so plaintext only exists while the request is built.
Results are candidates `{title, url, snippet}`: personas must `fetch_source` before they can `cite`.

OpenAI-protocol native search (Responses `web_search` / chat-completions search models) is not implemented:
vendor shapes differ and the router has no stable capability flag for it; such providers use brave/tavily.
"""

from __future__ import annotations

import logging
from collections.abc import Callable
from contextlib import AbstractContextManager
from typing import Any
from urllib.parse import urlsplit, urlunsplit

import httpx
from mye_kit.redact import redact

from ..llm.http import shared_client
from .errors import FetchError

KeyResolver = Callable[[], AbstractContextManager[str]]
_log = logging.getLogger(__name__)
_TIMEOUT = 10.0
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
    if isinstance(exc, httpx.HTTPStatusError):
        code = exc.response.status_code
        msg = "search key rejected" if code in (401, 403) else f"search backend HTTP {code}"
    elif isinstance(exc, httpx.TimeoutException):
        msg = "search backend timed out"
    elif isinstance(exc, KeyError):
        msg = "no search key configured"
    else:
        msg = f"search backend error ({type(exc).__name__})"
    _log.warning("%s search failed: %s", name, redact(msg))
    return FetchError(msg)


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
                r = await self._http().get(
                    BRAVE_URL, params={"q": query, "count": min(20, n * 2)},
                    headers={"X-Subscription-Token": key, "Accept": "application/json"}, timeout=_TIMEOUT)
            r.raise_for_status()
            rows = (r.json().get("web") or {}).get("results") or []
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
                r = await self._http().post(
                    TAVILY_URL, json={"query": query, "max_results": n, "search_depth": "basic"},
                    headers={"Authorization": f"Bearer {key}"}, timeout=_TIMEOUT)
            r.raise_for_status()
            rows = r.json().get("results") or []
        except Exception as e:
            raise _fail(self.name, e) from None
        return normalise_results(
            [{"title": x.get("title"), "url": x.get("url"), "snippet": x.get("content")} for x in rows], n)


class AnthropicNativeSearch(_Base):
    name = "native"

    def __init__(self, base_url: str, key_resolver: KeyResolver, model: str,
                 client: httpx.AsyncClient | None = None) -> None:
        super().__init__(key_resolver, client)
        self._base = base_url.rstrip("/")
        self._model = model

    async def search(self, query: str, max_results: int) -> list[dict[str, str]]:
        n = _clamp(max_results)
        body = {"model": self._model, "max_tokens": 256,
                "messages": [{"role": "user", "content": f"Search the web for: {query}"}],
                "tools": [{"type": "web_search_20250305", "name": "web_search", "max_uses": 1}]}
        try:
            with self._key() as key:
                r = await self._http().post(
                    f"{self._base}/v1/messages", json=body, timeout=_TIMEOUT,
                    headers={"x-api-key": key, "anthropic-version": "2023-06-01"})
            r.raise_for_status()
            blocks = r.json().get("content") or []
        except Exception as e:
            raise _fail(self.name, e) from None
        rows: list[dict[str, Any]] = []
        for b in blocks:
            if b.get("type") == "web_search_tool_result" and isinstance(b.get("content"), list):
                rows += [{"title": x.get("title"), "url": x.get("url"), "snippet": x.get("snippet") or ""}
                         for x in b["content"] if x.get("type") == "web_search_result"]
        return normalise_results(rows, n)


class OffSearch:
    name = "off"
    note = OFF_NOTE

    async def search(self, query: str, max_results: int) -> list[dict[str, str]]:
        return []
