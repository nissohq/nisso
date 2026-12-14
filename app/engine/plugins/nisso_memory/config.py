"""Provider settings, stored in ``<HERMES_HOME>/nisso_memory/config.json``.

Standalone: imports nothing from the engine at module level. Unknown keys in the file are kept on
save (the app may write keys a newer provider reads); a bad value reads as its default.
"""

from __future__ import annotations

import json
import logging
import os
import re
import tempfile
from dataclasses import asdict, dataclass, fields
from pathlib import Path
from types import MappingProxyType
from typing import Any
from zoneinfo import ZoneInfo

logger = logging.getLogger(__name__)

EMBEDDERS = ("auto", "api", "local", "none")
RECALL_MODES = ("auto", "nudge", "off")
CONFIG_NAME = "config.json"


@dataclass
class Config:
    embedder: str = "auto"
    recall_mode: str = "auto"
    extract_every_turns: int = 6
    extract_idle_minutes: int = 10
    digest_hour: int = 23
    strict_command_filter: bool = False
    tz: str | None = None


def config_path(home: str | os.PathLike) -> Path:
    return Path(home) / "nisso_memory" / CONFIG_NAME


def _valid_tz(v: Any) -> bool:
    if not isinstance(v, str) or not v.strip():
        return False
    try:
        ZoneInfo(v.strip())
        return True
    except Exception:  # noqa: BLE001 - ZoneInfoNotFoundError, ValueError on odd keys
        return False


def _int_in(v: Any, lo: int, hi: int) -> bool:
    return isinstance(v, int) and not isinstance(v, bool) and lo <= v <= hi


_VALIDATORS = MappingProxyType({
    "embedder": lambda v: v in EMBEDDERS,
    "recall_mode": lambda v: v in RECALL_MODES,
    "extract_every_turns": lambda v: _int_in(v, 1, 100),
    "extract_idle_minutes": lambda v: _int_in(v, 1, 24 * 60),
    "digest_hour": lambda v: _int_in(v, 0, 23),
    "strict_command_filter": lambda v: isinstance(v, bool),
    "tz": lambda v: v is None or _valid_tz(v),
})


def _coerce(key: str, v: Any) -> Any:
    """Lenient coercion for values that arrive as strings (``hermes memory setup`` text fields)."""
    if isinstance(v, str):
        s = v.strip()
        if key in ("extract_every_turns", "extract_idle_minutes", "digest_hour") and s.lstrip("-").isdigit():
            return int(s)
        if key == "strict_command_filter" and s.lower() in ("true", "false", "1", "0", "yes", "no"):
            return s.lower() in ("true", "1", "yes")
        if key == "tz":
            return s or None
        return s
    return v


def _read_raw(home) -> dict:
    p = config_path(home)
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as e:
        logger.warning("nisso_memory config unreadable (%s); using defaults", type(e).__name__)
        return {}
    return data if isinstance(data, dict) else {}


def from_dict(raw: dict) -> Config:
    cfg = Config()
    for f in fields(Config):
        if f.name not in raw:
            continue
        v = _coerce(f.name, raw[f.name])
        if _VALIDATORS[f.name](v):
            setattr(cfg, f.name, v.strip() if f.name == "tz" and isinstance(v, str) else v)
        else:
            logger.warning("nisso_memory config: bad value for %s; using the default", f.name)
    return cfg


def load(home) -> Config:
    return from_dict(_read_raw(home))


def save(home, values: dict) -> None:
    """Merge ``values`` (known keys validated, bad ones refused with ValueError) into the file,
    keeping unknown keys. Atomic replace."""
    raw = _read_raw(home)
    known = {f.name for f in fields(Config)}
    for k, v in (values or {}).items():
        if k in known:
            v = _coerce(k, v)
            if not _VALIDATORS[k](v):
                raise ValueError(f"invalid value for {k}")
        raw[k] = v
    p = config_path(home)
    p.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".config.", dir=str(p.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(raw, f, ensure_ascii=False, indent=2, sort_keys=True)
        os.replace(tmp, p)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def as_dict(cfg: Config) -> dict:
    return asdict(cfg)


def _local_iana() -> str | None:
    """The machine's IANA zone from ``TZ`` or the ``/etc/localtime`` symlink, if it names one."""
    env = os.environ.get("TZ", "").lstrip(":")
    if _valid_tz(env):
        return env
    try:
        target = os.path.realpath("/etc/localtime")
    except OSError:
        return None
    marker = "zoneinfo/"
    i = target.find(marker)
    if i >= 0:
        name = target[i + len(marker):]
        if _valid_tz(name):
            return name
    return None


def resolve_tz(cfg: Config, home: Any = None) -> str:
    """The install's zone: config ``tz``, then the engine's configured timezone (``hermes_time``, read
    lazily while ``initialize`` runs under the profile's home), then — where the engine is not importable
    (the app's CLI) — the same sources hermes_time reads for ``home`` (``HERMES_TIMEZONE``, then
    ``timezone:`` in ``<home>/config.yaml``), then the machine's zone, then UTC. So the CLI and the
    provider date a save the same way."""
    if cfg.tz and _valid_tz(cfg.tz):
        return cfg.tz
    try:
        from hermes_time import get_timezone_name  # noqa: PLC0415 - lazy engine import

        name = get_timezone_name()
        if _valid_tz(name):
            return name
    except Exception:  # noqa: BLE001 - standalone runs (tests, cli) have no engine
        if home is not None:
            name = os.environ.get("HERMES_TIMEZONE", "").strip() or _config_yaml_timezone(Path(home))
            if _valid_tz(name):
                return name
    return _local_iana() or "UTC"


_TZ_LINE = re.compile(r"""^timezone:\s*["']?([A-Za-z0-9_+\-/]+)["']?\s*(?:#.*)?$""", re.MULTILINE)


def _config_yaml_timezone(home: Path) -> str:
    """Top-level ``timezone`` of ``<home>/config.yaml`` (PyYAML when importable, else the plain line), or ""."""
    try:
        text = (home / "config.yaml").read_text(encoding="utf-8")
    except OSError:
        return ""
    try:
        import yaml  # noqa: PLC0415 - the core venv ships PyYAML; tests may not

        doc = yaml.safe_load(text)
        v = doc.get("timezone") if isinstance(doc, dict) else None
        return v.strip() if isinstance(v, str) else ""
    except ImportError:
        m = _TZ_LINE.search(text)
        return m.group(1) if m else ""
    except Exception:  # noqa: BLE001 - an unreadable config is no timezone
        return ""


def agent_id_for(hermes_home, agent_identity: Any = None) -> str:
    """``agent_identity`` if given, else the profile name (``…/profiles/<name>``), else ``default``."""
    if isinstance(agent_identity, str) and agent_identity.strip():
        return agent_identity.strip()
    p = Path(hermes_home)
    if p.parent.name == "profiles" and p.name:
        return p.name
    return "default"
