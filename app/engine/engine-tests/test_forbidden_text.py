"""What a guest may not send (app/src/shared/sharing-protocol.ts, forbiddenText), checked against the real, pinned engine:
the same texts go through both. Run by scripts/sharing/engine-tests.sh."""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

if os.environ.get("NISSO_ENGINE_TESTS") != "1":
    pytest.exit("run these with scripts/sharing/engine-tests.sh: they must not see the real ~/.hermes", 2)

from agent import context_references as refs
from cli import _looks_like_slash_command
from hermes_cli.input_sanitize import sanitize_user_prompt_text

CASES = json.loads((Path(__file__).parents[2] / "src/shared/forbidden-text.cases.json").read_text(encoding="utf-8"))


def is_reference(text: str) -> bool:
    text = sanitize_user_prompt_text(text)
    return bool(refs.REFERENCE_PATTERN.search(text) or refs._PLUGIN_REFERENCE_PATTERN.search(text))


def is_command(text: str) -> bool:
    return _looks_like_slash_command(sanitize_user_prompt_text(text).lstrip())


@pytest.mark.parametrize("text", CASES["reference"])
def test_engine_expands_these(text):
    assert is_reference(text)


@pytest.mark.parametrize("text", CASES["command"])
def test_engine_takes_these_for_commands(text):
    assert is_command(text)


@pytest.mark.parametrize("text", CASES["fine"])
def test_engine_takes_these_as_they_are(text):
    assert not is_reference(text) and not is_command(text)


def test_engine_still_looks_for_the_same():
    """A pin that changes any of these: look again at forbiddenText, then at the values here."""
    value = r'''(?P<value>(?:`[^`\n]+`|"[^"\n]+"|\'[^\'\n]+\')(?::\d+(?:-\d+)?)?|\S+)'''
    assert refs.REFERENCE_PATTERN.pattern == rf"(?<![\w/])@(?:(?P<simple>diff|staged)\b|(?P<kind>file|folder|git|url):{value})"
    assert refs._PLUGIN_REFERENCE_PATTERN.pattern == rf"(?<![\w/])@(?P<kind>[a-zA-Z][a-zA-Z0-9_-]*):{value}"
    assert refs.REFERENCE_PATTERN.flags == refs._PLUGIN_REFERENCE_PATTERN.flags == 32  # re.UNICODE alone: case counts
    # What it removes from a text before it looks. forbiddenText relies on every one of them ending in 00~ or 01~.
    for marker in ("\x1b[200~", "\x1b[201~", "^[[200~", "^[[201~", "[200~", "[201~", "00~", "01~"):
        assert sanitize_user_prompt_text(marker) == ""
