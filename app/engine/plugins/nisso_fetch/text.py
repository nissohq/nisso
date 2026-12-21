"""Page text for the Nisso page reader: HTML and plain formats to markdown."""
from __future__ import annotations

import re
from urllib.parse import urljoin, urlsplit

import lxml.html

from .fetch import Fetched

_PLAIN_TYPES = {"text/plain", "text/markdown", "application/json", "text/xml", "application/xml"}
_DROP = ("script", "style", "noscript", "template", "svg", "nav", "footer", "aside", "iframe",
         "input", "select", "textarea", "button")
_HEADINGS = {f"h{i}": "#" * i for i in range(1, 7)}
_BLOCKS = {
    "p", "ul", "ol", "pre", "table", "blockquote", "div", "section", "article", "main", "dl", "dt", "dd",
    "figure", "figcaption", "form", "header", "details", "summary", "address", "fieldset", "hr", "body", *_HEADINGS,
}
_META_CHARSET = re.compile(rb"""<meta[^>]+charset\s*=\s*["']?\s*([A-Za-z0-9_.:-]+)""", re.I)
_XML_DECL = re.compile(r"^\s*<\?xml[^>]*\?>", re.I)
_WS = re.compile(r"\s+")

_JS_MARKERS = (
    "cf-challenge", "__cf_chl", "id=\"challenge-form\"", "id='challenge-form'", "id=challenge-form",
    "<title>just a moment...</title>",
)
_MARKER_LIMIT = 2000  # markers only count for pages with less text than this
_NOSCRIPT = re.compile(r"<noscript[^>]*>(.*?)</noscript>", re.I | re.S)
_ENABLE_JS = re.compile(r"(enable|turn on|requires?|need)[^<]{0,40}javascript", re.I)


def is_pdf(f: Fetched) -> bool:
    return f.content_type == "application/pdf" or f.body[:5] == b"%PDF-"


def needs_js(html: str, text: str) -> bool:
    """True when the extracted text is too little or the page is a JS shell / challenge."""
    n = len(text.strip())
    if n < 400:
        return True
    if n >= _MARKER_LIMIT:
        return False
    low = html.lower()
    if any(m in low for m in _JS_MARKERS):
        return True
    return any(_ENABLE_JS.search(m.group(1)) for m in _NOSCRIPT.finditer(html))


def to_text(f: Fetched) -> tuple[str, str] | None:
    ct = f.content_type
    if ct in ("text/html", "application/xhtml+xml"):
        return _html_to_markdown(_decode(f), f.url)
    if ct in _PLAIN_TYPES or ct.endswith("+json") or ct.endswith("+xml"):
        return "", _decode_plain(f)
    return None


def _try(body: bytes, name: str | None) -> str | None:
    if not name:
        return None
    try:
        return body.decode(name.strip())
    except (LookupError, UnicodeDecodeError):
        return None


def _decode(f: Fetched) -> str:
    m = _META_CHARSET.search(f.body[:8192])
    meta = m.group(1).decode("ascii", "ignore") if m else None
    for name in (f.charset, meta):
        s = _try(f.body, name)
        if s is not None:
            return s
    return f.body.decode("utf-8", "replace")


def _decode_plain(f: Fetched) -> str:
    s = _try(f.body, f.charset)
    return s if s is not None else f.body.decode("utf-8", "replace")


def _collapse(s: str) -> str:
    return _WS.sub(" ", s).strip()


def _html_to_markdown(html: str, base: str) -> tuple[str, str]:
    html = _XML_DECL.sub("", html)
    if not html.strip():
        return "", ""
    try:
        doc = lxml.html.document_fromstring(html)
    except (ValueError, lxml.etree.ParserError):
        return "", ""
    title = _title(doc)
    for el in list(doc.iter(*_DROP)):
        if el.getparent() is not None:
            el.drop_tree()
    for el in list(doc.iter("header")):  # kept inside article/main (the h1 often lives there)
        if not any(a.tag in ("article", "main") for a in el.iterancestors()):
            el.drop_tree()
    root = doc.find(".//main")
    if root is None:
        arts = doc.findall(".//article")
        root = arts[0] if len(arts) == 1 else None
    if root is None:
        root = doc.find(".//body")
    if root is None:
        root = doc
    out: list[str] = []
    _walk(root, out, base)
    return title, "\n\n".join(out)


def _title(doc) -> str:
    for meta in doc.iter("meta"):
        if (meta.get("property") or "").lower() == "og:title" and _collapse(meta.get("content") or ""):
            return _collapse(meta.get("content"))
    t = doc.find(".//title")
    return _collapse(t.text_content()) if t is not None else ""


def _walk(el, out: list[str], base: str) -> None:
    buf: list[str] = [el.text or ""]

    def flush() -> None:
        s = _collapse("".join(buf))
        if s:
            out.append(s)
        buf.clear()

    for child in el:
        tag = child.tag if isinstance(child.tag, str) else None
        if tag in _BLOCKS:
            flush()
            _block(child, tag, out, base)
        elif tag:
            buf.append(_inline(child, base))
        buf.append(child.tail or "")
    flush()


def _block(el, tag: str, out: list[str], base: str) -> None:
    if tag in _HEADINGS:
        s = _collapse(_inline_all(el, base))
        if s:
            out.append(f"{_HEADINGS[tag]} {s}")
    elif tag == "p":
        s = _collapse(_inline_all(el, base))
        if s:
            out.append(s)
    elif tag in ("ul", "ol"):
        s = _list(el, tag == "ol", base)
        if s:
            out.append(s)
    elif tag == "pre":
        code = el.text_content().strip("\n")
        if code.strip():
            out.append(f"```\n{code}\n```")
    elif tag == "table":
        rows = []
        for tr in el.iter("tr"):
            cells = [_collapse(_inline_all(c, base)) for c in tr if c.tag in ("td", "th")]
            if any(cells):
                rows.append(" | ".join(cells))
        if rows:
            out.append("\n".join(rows))
    elif tag == "blockquote":
        inner: list[str] = []
        _walk(el, inner, base)
        if inner:
            out.append("\n".join("> " + ln if ln else ">" for ln in "\n\n".join(inner).split("\n")))
    elif tag == "hr":
        pass
    else:
        _walk(el, out, base)


def _list(el, ordered: bool, base: str) -> str:
    lines: list[str] = []
    n = 0
    for li in el:
        if li.tag != "li":
            continue
        inner: list[str] = []
        _walk(li, inner, base)
        if not inner:
            continue
        n += 1
        marker = f"{n}. " if ordered else "- "
        text = "\n".join(inner).split("\n")
        lines.append(marker + text[0])
        lines.extend("  " + ln for ln in text[1:])
    return "\n".join(lines)


def _inline_all(el, base: str) -> str:
    parts = [el.text or ""]
    for child in el:
        if isinstance(child.tag, str):
            parts.append(_inline(child, base))
        parts.append(child.tail or "")
    return "".join(parts)


def _inline(el, base: str) -> str:
    tag = el.tag
    if tag == "br":
        return " "
    if tag in ("img", "input", "button", "select", "textarea"):
        return ""
    inner = _inline_all(el, base)
    if tag == "a":
        label = _collapse(inner)
        href = (el.get("href") or "").strip()
        url = urljoin(base, href) if href else ""
        if label and urlsplit(url).scheme in ("http", "https"):
            return f"[{label}]({url})"
        return inner
    if tag == "code":
        code = _collapse(inner)
        return f"`{code}`" if code else ""
    return inner
