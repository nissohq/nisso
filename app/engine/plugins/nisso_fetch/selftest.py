"""Does the page reader work on this Python? Run as `python -I selftest.py`; prints `ok` and exits 0 only when every
check holds, else prints the failed checks. Needs nothing of the engine and no network."""

from __future__ import annotations

import ipaddress
import sys
from pathlib import Path

# Run as a script, this file's folder is the plugin; the package is one up.
if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from nisso_fetch import address, text  # noqa: E402
from nisso_fetch.fetch import Fetched  # noqa: E402

_PAGE = ("<html><head><meta charset='iso-8859-2'><title>Teszt</title></head><body><nav>menu</nav>"
         "<main><h1>Cím</h1><p>árvíztűrő tükörfúrógép</p></main></body></html>")


def run_selftest() -> list[str]:
    """The checks that failed."""
    html = Fetched(url="https://example.com/", status=200, content_type="text/html", charset=None,
                   body=_PAGE.encode("iso-8859-2"), truncated=False)
    plain = Fetched(url="https://example.com/a.txt", status=200, content_type="text/plain", charset="utf-8",
                    body=b"plain text", truncated=False)
    parsed = text.to_text(html) or ("", "")
    checks = {
        "public": address.is_public(ipaddress.ip_address("93.184.216.34")),
        "loopback": not address.is_public(ipaddress.ip_address("127.0.0.1")),
        "mapped": not address.is_public(ipaddress.ip_address("::ffff:10.0.0.1")),
        "html": parsed[0] == "Teszt" and "# Cím" in parsed[1] and "árvíztűrő tükörfúrógép" in parsed[1]
                and "menu" not in parsed[1],
        "plain": (text.to_text(plain) or ("", ""))[1].strip() == "plain text",
    }
    return [name for name, ok in checks.items() if not ok]


if __name__ == "__main__":
    try:
        failed = run_selftest()
    except Exception as e:  # noqa: BLE001 - any error is a failed self-test
        failed = [f"error: {e!r}"]
    print("ok" if not failed else "failed: " + ", ".join(failed))
    sys.exit(1 if failed else 0)
