from __future__ import annotations

import gzip
import hashlib
import os
import stat
import time

from mye_agents.page_cache import PageCache

URL = "https://Example.com:443/a/b?q=secret-query#frag"


def test_round_trip_and_hash_key(tmp_path):
    c = PageCache(tmp_path / "sources")
    key = c.put(URL, "hello world")
    assert key == c.key(URL) and len(key) == 64 and int(key, 16) >= 0
    assert c.get(URL) == "hello world"
    # normalisation: host case, default port, fragment do not change the key
    assert c.key("https://example.com/a/b?q=secret-query") == key
    assert c.key("https://example.com/other") != key
    assert c.get("https://example.com/missing") is None


def test_no_raw_url_on_disk_and_mode(tmp_path):
    c = PageCache(tmp_path / "sources")
    key = c.put(URL, "body")
    names = [p.name for p in (tmp_path / "sources").iterdir()]
    assert names == [f"{key}.txt.gz"]
    assert "example" not in names[0] and "secret" not in names[0]
    assert stat.S_IMODE(os.stat(tmp_path / "sources" / names[0]).st_mode) == 0o600
    assert key == hashlib.sha256(b"https://example.com/a/b?q=secret-query").hexdigest()
    # the file content is only the page text
    with gzip.open(tmp_path / "sources" / names[0], "rb") as f:
        assert f.read() == b"body"


def test_oversize_page_is_truncated(tmp_path):
    c = PageCache(tmp_path, max_bytes_per_page=10)
    c.put(URL, "é" * 20)  # 2 bytes per char
    got = c.get(URL)
    assert got == "é" * 5
    assert len(got.encode()) <= 10


def test_corrupted_gz_returns_none(tmp_path):
    c = PageCache(tmp_path)
    key = c.put(URL, "text")
    (tmp_path / f"{key}.txt.gz").write_bytes(b"not gzip at all")
    assert c.get(URL) is None
    (tmp_path / f"{key}.txt.gz").write_bytes(gzip.compress(b"\xff\xfe\xfa"))
    assert c.get(URL) is None
    (tmp_path / f"{key}.txt.gz").write_bytes(gzip.compress(b"truncated")[:-6])
    assert c.get(URL) is None


def test_overwrite_leaves_no_temp_files(tmp_path):
    c = PageCache(tmp_path)
    c.put(URL, "one")
    c.put(URL, "two")
    assert c.get(URL) == "two"
    assert len(list(tmp_path.iterdir())) == 1


async def test_async_wrappers(tmp_path):
    c = PageCache(tmp_path)
    k = await c.aput(URL, "async")
    assert k == c.key(URL) and await c.aget(URL) == "async"


def test_root_dir_is_private(tmp_path):
    root = tmp_path / "sources"
    PageCache(root).put(URL, "x")
    assert stat.S_IMODE(os.stat(root).st_mode) == 0o700
    wide = tmp_path / "wide"
    wide.mkdir()
    # nosemgrep: python.lang.security.audit.insecure-file-permissions.insecure-file-permissions -- deliberately wide mode to test that PageCache tightens it  # noqa: E501
    os.chmod(wide, 0o755)  # noqa: S103
    PageCache(wide).put(URL, "x")
    assert stat.S_IMODE(os.stat(wide).st_mode) == 0o700


def test_ttl_expiry_by_clock_and_page_document(tmp_path):
    now = [5_000_000.0]
    c = PageCache(tmp_path / "s", clock=lambda: now[0])
    assert c.ttl_s == 7 * 24 * 3600
    # plain entries: mtime is real time, so a clock a week+ ahead sees them expired
    c.put(URL, "hello")
    assert c.get(URL) == "hello"
    c2 = PageCache(tmp_path / "s", clock=lambda: time.time() + 8 * 24 * 3600)
    assert c2.get(URL) is None
    c.put_page(URL, final_url="https://example.com/final", content_type="text/html", title="T", text="body")
    doc = c.get_page(URL)
    assert doc is not None
    assert (doc["final_url"], doc["content_type"], doc["title"], doc["text"]) == (
        "https://example.com/final", "text/html", "T", "body")
    assert doc["fetched_at"] == 5_000_000.0
    real = PageCache(tmp_path / "t", ttl_s=100)
    real.put_page(URL, final_url=URL, content_type="text/html", title="T", text="body")
    assert real.get_page(URL) is not None
    stale = PageCache(tmp_path / "t", ttl_s=100, clock=lambda: time.time() + 500)
    assert stale.get_page(URL) is None


def test_get_page_rejects_foreign_or_corrupt_documents(tmp_path):
    c = PageCache(tmp_path / "s")
    c.put(URL, "just text, old layout")
    assert c.get_page(URL) is None
    c.put(URL, '{"v": 1, "final_url": 3}')
    assert c.get_page(URL) is None


def test_put_page_oversize_text_still_valid_json(tmp_path):
    c = PageCache(tmp_path / "s", max_bytes_per_page=2000)
    c.put_page(URL, final_url=URL, content_type="text/plain", title="t", text="é" * 5000)
    doc = c.get_page(URL)
    assert doc is not None and doc["truncated"] is True and 0 < len(str(doc["text"])) < 5000
