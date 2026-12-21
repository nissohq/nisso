"""Per-URL decision of the Nisso page reader: own fetch first, free tier only when needed."""
from __future__ import annotations

from typing import Callable

from .fetch import FetchError, Fetched, fetch
from .text import _decode, is_pdf, needs_js, to_text

BROWSER_HINT = "This page needs a real browser; open it with the browser tool."
_FREE_TIER_STATUS = {403, 429, 503}
_HTML = ("text/html", "application/xhtml+xml")


def _error(url: str, message: str) -> dict:
    return {"url": url, "title": "", "content": "", "error": message}


def _document(url: str, title: str, content: str, **extra) -> dict:
    meta = {"sourceURL": url, "title": title}
    meta.update(extra)
    return {"url": url, "title": title, "content": content, "raw_content": content, "metadata": meta}


def read(url: str, *, strict: bool, allow_private: bool,
         keyless: Callable[[str], dict] | None, fetcher=fetch, ip_ok: Callable | None = None) -> dict:
    own: dict | None = None
    private = False  # an address on the way was not public: the URL is not sent to the free tier

    def free_tier() -> dict:
        if keyless is not None and not private:
            try:
                entry = keyless(url)
            except Exception:  # noqa: BLE001 - free tier failures never reach the bot
                entry = None
            if isinstance(entry, dict) and not entry.get("error") \
                    and str(entry.get("content") or "").strip():
                meta = dict(entry.get("metadata") or {})
                meta["source"] = "free tier"
                return {**entry, "metadata": meta}
        if own is not None:
            doc = dict(own)
            doc["metadata"] = {**own["metadata"], "note": BROWSER_HINT}
            return doc
        return _error(url, BROWSER_HINT)

    try:
        f: Fetched = fetcher(url, strict=strict, allow_private=allow_private, ip_ok=ip_ok)
    except FetchError as e:
        if e.kind in ("blocked", "scheme"):
            return _error(url, str(e))
        private = e.private
        return free_tier()
    private = f.private

    if f.status in _FREE_TIER_STATUS:
        return free_tier()
    if f.status >= 400:
        return _error(url, f"HTTP {f.status} from origin")
    if is_pdf(f):
        return free_tier()
    parsed = to_text(f)
    if parsed is None:
        return _error(url, f"This is not a web page ({f.content_type or 'unknown type'}). "
                           "Download it or open it with the browser tool.")
    title, content = parsed
    own = _document(f.url, title, content)
    if f.content_type in _HTML and needs_js(_decode(f), content):
        return free_tier()
    return own
