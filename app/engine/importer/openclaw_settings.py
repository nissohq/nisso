"""The settings of an OpenClaw install: its relaxed JSON, other files it takes in, and how it writes down a secret."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from import_shared import Problems, parse_env, read_text

# It was called Clawdbot and Moltbot before.
_FILES = ("openclaw.json", "clawdbot.json", "moltbot.json")
HOME_NAMES = {".openclaw", ".clawdbot", ".moltbot"}
_INCLUDE_DEPTH = 10

_TOKEN = re.compile(
    r"""(?P<skip>[\s\ufeff]+|//[^\n\r\u2028\u2029]*|/\*.*?\*/)
    |(?P<text>"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')
    |(?P<mark>[{}\[\],:])
    |(?P<number>[+-]?(?:0[xX][0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)(?![\w$.]))
    |(?P<word>[^\W\d][\w$]*|\$[\w$]*)""",
    re.S | re.X,
)
_ESCAPE = re.compile(r"\\(?:u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|(\r\n|.))", re.S)
_ESCAPED = {"n": "\n", "t": "\t", "r": "\r", "b": "\b", "f": "\f", "v": "\v", "0": "\0", "\n": "", "\r\n": "", "\r": "",
            "\u2028": "", "\u2029": ""}


def load_json5(text: str) -> Any:
    """JSON, also with the freedoms OpenClaw allows: comments, trailing commas, bare names, single quotes."""
    try:
        return json.loads(text)
    except ValueError:
        return json.loads(_plain_json(text))


def _plain_json(text: str) -> str:
    tokens: list[tuple[str, str]] = []
    at = 0
    while at < len(text):
        m = _TOKEN.match(text, at)
        if m is None:
            raise ValueError("not JSON5")
        at = m.end()
        if m.lastgroup != "skip":
            tokens.append((m.lastgroup or "", m[0]))
    out = []
    for i, (kind, t) in enumerate(tokens):
        after = tokens[i + 1][1] if i + 1 < len(tokens) else ""
        if kind == "text":
            t = json.dumps(_ESCAPE.sub(lambda e: chr(int(e[1] or e[2], 16)) if e[1] or e[2] else _ESCAPED.get(e[3], e[3]), t[1:-1]))
        elif kind == "word" and after == ":":
            t = json.dumps(t)
        elif kind == "number":
            digits = t.lstrip("+-")
            value = int(digits, 16) if digits[:2] in ("0x", "0X") else float(digits) if re.search(r"[.eE]", digits) else int(digits)
            t = ("-" if t[0] == "-" else "") + json.dumps(value)
        elif t == "," and after and after in "}]":
            continue
        out.append(t)
    return " ".join(out)  # a bare word that is no value is refused by the JSON reader


def load_settings(root: Path, problems: Problems) -> dict:
    for name in _FILES:
        file = root / name
        if file.exists():
            with problems.part("config"):
                data = _with_includes(load_json5(read_text(file)), file, root.resolve(), problems, 0)
                if not isinstance(data, dict):
                    raise ValueError("not a mapping")
                return data
            break
    return {}


def _with_includes(value: Any, file: Path, root: Path, problems: Problems, depth: int) -> Any:
    """`{"$include": "./a.json5", ...}` takes other files in; what stands next to it wins."""
    if isinstance(value, list):
        return [_with_includes(v, file, root, problems, depth) for v in value]
    if not isinstance(value, dict):
        return value
    rest = {k: _with_includes(v, file, root, problems, depth) for k, v in value.items() if k != "$include"}
    if "$include" not in value:
        return rest
    names = value["$include"] if isinstance(value["$include"], list) else [value["$include"]]
    merged: Any = {}
    for name in names:
        with problems.part("config"):
            other = (file.parent / name).resolve()
            if depth >= _INCLUDE_DEPTH or not other.is_relative_to(root) or not other.is_file():
                raise ValueError("cannot be taken in")
            merged = _merge(merged, _with_includes(load_json5(read_text(other)), other, root, problems, depth + 1))
    return _merge(merged, rest) if rest else merged


def _merge(a: Any, b: Any) -> Any:
    if isinstance(a, dict) and isinstance(b, dict):
        return {**a, **{k: _merge(a[k], v) if k in a else v for k, v in b.items()}}
    if isinstance(a, list) and isinstance(b, list):
        return [*a, *b]
    return b


def load_env(root: Path, config: dict, problems: Problems) -> dict[str, str]:
    """What a `${NAME}` can stand for. The `.env` wins over the `env` part of the settings, as it did there."""
    out: dict[str, str] = {}
    with problems.part("config"):
        own = config.get("env") or {}
        for group in (own, own.get("vars") or {}):
            out.update({k: v for k, v in group.items() if isinstance(v, str)})
    with problems.part("env"):
        out.update(parse_env(read_text(root / ".env")))
    return out


def plain_refs(value: Any) -> Any:
    """Every `{source, provider, id}` as a `${…}`. One to a file, a command or a password store is never looked up: its
    name has no value in any `.env`, so it is always reported as missing."""
    if isinstance(value, dict):
        if isinstance(value.get("source"), str) and isinstance(value.get("id"), str) and value.keys() <= {"source", "provider", "id"}:
            return f"${{{value['id']}}}" if value["source"] == "env" else missing_ref(f"{value['source']} {value['id']}")
        return {k: plain_refs(v) for k, v in value.items()}
    if isinstance(value, list):
        return [plain_refs(v) for v in value]
    return value


def missing_ref(where: str) -> str:
    return f"${{secret in {re.sub(r'[{}$]', '', where)}}}"
