"""Page text of the Nisso page reader: HTML and plain formats to markdown (no network)."""
from nisso_fetch import text
from nisso_fetch.fetch import Fetched


def _f(body, ctype="text/html", charset="utf-8", url="https://example.com/a/b", truncated=False):
    if isinstance(body, str):
        body = body.encode(charset or "utf-8")
    return Fetched(url=url, status=200, content_type=ctype, charset=charset, body=body, truncated=truncated)


ARTICLE = """<!doctype html><html><head><title>Plain title</title>
<meta property="og:title" content="Social title"><style>.x{color:red}</style></head>
<body><nav>NAVTEXT menu</nav><header>HEADERTEXT</header>
<main><h1>Main heading</h1><p>First <b>para</b> with a <a href="/docs/x?a=1">link</a>
and <code>inline()</code>.</p>
<h2>Sub</h2><ul><li>one</li><li>two</li></ul><ol><li>first</li><li>second</li></ol>
<pre>def f():
    return 1
</pre>
<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>
<script>var SCRIPTTEXT=1;</script></main>
<footer>FOOTERTEXT</footer></body></html>"""


def test_article_to_markdown():
    title, md = text.to_text(_f(ARTICLE))
    assert title == "Social title"
    assert "# Main heading" in md
    assert "## Sub" in md
    assert "- one\n- two" in md
    assert "1. first\n2. second" in md
    assert "[link](https://example.com/docs/x?a=1)" in md
    assert "`inline()`" in md
    assert "```\ndef f():\n    return 1\n```" in md
    assert "A | B" in md and "1 | 2" in md
    for gone in ("NAVTEXT", "HEADERTEXT", "FOOTERTEXT", "SCRIPTTEXT", "color:red"):
        assert gone not in md


def test_title_falls_back_to_title_tag():
    title, _ = text.to_text(_f("<html><head><title> Only  title </title></head><body><p>x</p></body></html>"))
    assert title == "Only title"


def test_hungarian_latin2_meta_charset():
    s = "árvíztűrő tükörfúrógép"
    for cs in ("iso-8859-2", "windows-1250"):
        html = f'<html><head><meta charset="{cs}"></head><body><p>{s}</p></body></html>'
        _, md = text.to_text(_f(html.encode(cs), charset=None))
        assert s in md
    html = f'<html><head><meta http-equiv="Content-Type" content="text/html; charset=iso-8859-2"></head><body><p>{s}</p></body></html>'
    _, md = text.to_text(_f(html.encode("iso-8859-2"), charset=None))
    assert s in md


def test_header_charset_wins_and_bad_bytes_do_not_raise():
    _, md = text.to_text(_f(b"<html><body><p>caf\xff \xe9</p></body></html>", charset=None))
    assert "caf" in md


def test_plain_json_xml_pass_through():
    for ctype, body in [("text/plain", "hello"), ("text/markdown", "# h"), ("application/json", '{"a": 1}'),
                        ("application/ld+json", "{}"), ("text/xml", "<a>x</a>"), ("application/xml", "<a/>"),
                        ("application/atom+xml", "<feed/>")]:
        assert text.to_text(_f(body, ctype=ctype)) == ("", body)


def test_image_is_not_read():
    assert text.to_text(_f(b"\x89PNG", ctype="image/png", charset=None)) is None


def test_pdf_detected_by_magic():
    assert text.is_pdf(_f(b"%PDF-1.7 rest", ctype="application/octet-stream", charset=None))
    assert text.is_pdf(_f(b"junk", ctype="application/pdf", charset=None))
    assert not text.is_pdf(_f("<html></html>"))


def test_js_shell_needs_js():
    html = '<html><body><div id="root"></div><noscript>You need to enable JavaScript to run this app.</noscript></body></html>'
    _, md = text.to_text(_f(html))
    assert text.needs_js(html, md)


def test_form_wrapped_body_keeps_text_and_drops_controls():
    html = ('<html><body><form runat="server"><article><h1>Wrapped</h1><p>Body text here.</p>'
            '<input value="INPUTVAL"><button>BTNTEXT</button><select><option>OPTTEXT</option></select>'
            '<textarea>AREATEXT</textarea></article></form></body></html>')
    _, md = text.to_text(_f(html))
    assert "# Wrapped" in md and "Body text here." in md
    for gone in ("INPUTVAL", "BTNTEXT", "OPTTEXT", "AREATEXT"):
        assert gone not in md


def test_header_kept_inside_article_dropped_elsewhere():
    html = ("<html><body><header><h1>SITEHEAD</h1></header>"
            "<article><header><h1>T</h1></header><p>text</p></article></body></html>")
    _, md = text.to_text(_f(html))
    assert "# T" in md and "SITEHEAD" not in md


def test_markers_count_only_for_short_pages():
    banner = "<noscript>Please enable JavaScript to continue</noscript>"
    mid, big = "word " * 200, "word " * 450  # ~1000 and ~2250 chars
    assert text.needs_js(f"<html>{banner}<body>{mid}</body></html>", mid)
    assert not text.needs_js(f"<html>{banner}<body>{big}</body></html>", big)
    assert text.needs_js("<html><body>tiny</body></html>", "tiny")
    assert not text.needs_js("<html><body>" + mid + "</body></html>", mid)


def test_markers_need_js_when_text_is_moderate():
    long = "word " * 200
    for marker in ('<div class="cf-challenge"></div>', "<script>window.__cf_chl_opt={}</script>",
                   "<title>Just a moment...</title>", '<form id="challenge-form"></form>',
                   "<noscript>Please enable JavaScript to continue</noscript>"):
        assert text.needs_js(f"<html>{marker}<body>{long}</body></html>", long)


def test_long_article_does_not_need_js():
    long = "A real sentence about things. " * 40
    html = f"<html><head><title>T</title></head><body><article><p>{long}</p></article></body></html>"
    _, md = text.to_text(_f(html))
    assert len(md) >= 400
    assert not text.needs_js(html, md)


def test_truncated_html_still_parses():
    _, md = text.to_text(_f("<html><body><main><h1>Cut</h1><p>half a par", truncated=True))
    assert "# Cut" in md and "half a par" in md
