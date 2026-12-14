"""Shared pytest fixtures. No network, no home directory: every test gets its own HERMES_HOME.

The memories in these tests are often in Hungarian on purpose: the memory plugin has Hungarian date words, stop words,
word endings and injection guards, and the same sentences (an invented bakery) are in its evaluation corpus.
"""

from __future__ import annotations

import os
import sys
import threading
import types
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

_ENGINE = Path(__file__).resolve().parents[1]
for _p in (_ENGINE / "tests" / "stubs", _ENGINE / "plugins"):
    if str(_p) not in sys.path:
        sys.path.insert(0, str(_p))

TZ = "Europe/Budapest"


class Clock:
    """A settable clock in unix seconds. Default: 2026-12-10 12:00 Europe/Budapest."""

    def __init__(self, t: int | None = None):
        self.t = t if t is not None else int(datetime(2026, 12, 10, 12, 0, tzinfo=ZoneInfo(TZ)).timestamp())
        self.tz = TZ

    def __call__(self) -> int:
        return self.t

    def now(self) -> int:
        return self.t

    def set(self, y: int, mo: int, d: int, h: int = 12, mi: int = 0) -> int:
        self.t = int(datetime(y, mo, d, h, mi, tzinfo=ZoneInfo(TZ)).timestamp())
        return self.t

    def advance(self, seconds: int) -> int:
        self.t += seconds
        return self.t


class FakeAux:
    """Stands in for the auxiliary LLM: records each message list, returns queued replies in order."""

    def __init__(self):
        self.calls: list[list[dict]] = []
        self.replies: list[str | Exception] = []

    def queue(self, *replies: str | Exception) -> None:
        self.replies.extend(replies)

    def __call__(self, messages: list[dict], **_kw) -> str:
        self.calls.append(messages)
        if not self.replies:
            return "[]"
        r = self.replies.pop(0)
        if isinstance(r, Exception):
            raise r
        return r


class FakeEngine:
    """What nisso's hooks ask of the engine: the profile of the call, and the tools registered for each profile's scope.
    `home` None: the engine cannot say whose call it is."""

    def __init__(self):
        self.home: Path | None = None
        self.scoped: dict[str, dict[str, str]] = {}  # scope -> tool -> toolset
        self.broken = False  # the registry raises
        self._lock = threading.RLock()

    def register(self, home: Path, tool: str, toolset: str | None = None) -> None:
        server = tool.split("__")[1] if tool.startswith("mcp__") else None
        self.scoped.setdefault(os.path.realpath(home), {})[tool] = toolset or (f"mcp-{server}" if server else "x")

    def get_hermes_home(self) -> Path:
        if self.home is None:
            raise RuntimeError("no profile")
        return self.home

    # tools.registry.registry, as far as the hooks use it
    def _toolset_entries(self, toolset: str, scope) -> list:
        if self.broken:
            raise RuntimeError("the registry broke")
        tools = self.scoped.get(os.path.realpath(scope), {})
        return [types.SimpleNamespace(name=n, toolset=t) for n, t in tools.items() if t == toolset]

    def get_toolset_for_tool(self, name: str) -> str | None:
        if self.broken:
            raise RuntimeError("the registry broke")
        return self.scoped.get(os.path.realpath(self.get_hermes_home()), {}).get(name)


@pytest.fixture
def fake_engine(monkeypatch) -> FakeEngine:
    fake = FakeEngine()
    constants = types.ModuleType("hermes_constants")
    constants.get_hermes_home = fake.get_hermes_home
    constants.get_hermes_home_override = lambda: None
    tools, registry = types.ModuleType("tools"), types.ModuleType("tools.registry")
    registry.registry = fake
    tools.registry = registry
    tools.__path__ = []
    for name, module in (("hermes_constants", constants), ("tools", tools), ("tools.registry", registry)):
        monkeypatch.setitem(sys.modules, name, module)
    return fake


@pytest.fixture
def hermes_home(tmp_path: Path) -> Path:
    home = tmp_path / "hermes_home"
    home.mkdir()
    return home


@pytest.fixture
def clock() -> Clock:
    return Clock()


@pytest.fixture
def fake_aux() -> FakeAux:
    return FakeAux()
