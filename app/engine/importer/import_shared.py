"""What every import source needs: reading a database without touching it, finding secrets, and copying skills.

Its own module because `nisso_import.py` runs as `__main__`: a source importing from it would load it a second time.
"""

from __future__ import annotations

import contextlib
import json
import os
import pwd
import re
import shutil
import sqlite3
import stat
import tempfile
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl, quote, unquote, urlsplit

# Runs of these sources are not conversations with a person.
AUTOMATIC = {"cron", "kanban", "subagent", "oneshot"}
DAY = 86_400
_SIDECARS = ("-wal", "-shm", "-journal")


class Refused(Exception):
    """A failure the caller can act on. `code` is all that is ever printed."""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


# --- databases


class _NotInPlace(Exception):
    """This database cannot be read where it is without risking a write next to it."""


class _Changed(_NotInPlace):
    """It was written during a read that takes no lock, so what was read is worthless."""


def _beside(db: Path, suffix: str) -> Path:
    return db.with_name(db.name + suffix)


def _stamp(db: Path) -> list[tuple[int, int] | None]:
    """Changes when another process writes the database. Not `-shm`: readers write that too."""
    out: list[tuple[int, int] | None] = []
    for p in (db, _beside(db, "-wal"), _beside(db, "-journal")):
        try:
            st = p.stat()
            out.append((st.st_size, st.st_mtime_ns))
        except FileNotFoundError:
            out.append(None)
    return out


def _read_mode(src: Path) -> str:
    """How `src` can be opened in place without a write. A plain `mode=ro` creates a missing -wal or -shm, and marks
    itself as a reader in one that is there."""
    with open(src, "rb") as f:
        header = f.read(20)
    wal, shm = _beside(src, "-wal").exists(), _beside(src, "-shm").exists()
    if wal and shm:
        return "mode=ro&readonly_shm=1"
    if wal:
        raise _NotInPlace
    return "mode=ro&immutable=1" if header[18:19] == b"\x02" else "mode=ro"  # byte 18: 2 is WAL mode


@contextlib.contextmanager
def _in_place(src: Path) -> Iterator[sqlite3.Connection]:
    before, mode = _stamp(src), _read_mode(src)
    with contextlib.closing(sqlite3.connect(f"file:{quote(str(src))}?{mode}", uri=True, timeout=10)) as conn:
        yield conn
    if "immutable" in mode and _stamp(src) != before:
        raise _Changed


def _drop(db: Path) -> None:
    for p in (db, *(_beside(db, s) for s in _SIDECARS)):
        p.unlink(missing_ok=True)


def _copy_files(src: Path, dst: Path) -> None:
    for _ in range(3):
        before = _stamp(src)
        _drop(dst)
        shutil.copyfile(src, dst)
        for suffix in ("-wal", "-journal"):  # not -shm: SQLite makes it again
            with contextlib.suppress(FileNotFoundError):
                shutil.copyfile(_beside(src, suffix), _beside(dst, suffix))
        if _stamp(src) == before:
            return
    raise Refused("unreadable")


def is_same_file(a: Path, b: Path) -> bool:
    """Asks the disk: the same path can be written in other capitals, or go through a link."""
    try:
        return os.path.samefile(a, b)
    except OSError:
        return False


def copy_database(src: Path, dst: Path) -> None:
    """A consistent copy of `src` with the committed rows only, as one file without sidecars. The source is only read."""
    src, dst = Path(src), Path(dst)
    if is_same_file(src, dst):
        raise Refused("bad_path")
    try:
        _drop(dst)
        try:
            if not _beside(src, "-wal").exists():
                raise _NotInPlace
            with _in_place(src) as conn, contextlib.closing(sqlite3.connect(dst)) as out:
                # In one step: in chunks it starts over at every write of a busy writer and never ends.
                conn.backup(out, pages=-1)
        except (_NotInPlace, sqlite3.OperationalError):
            _copy_files(src, dst)
        with contextlib.closing(sqlite3.connect(dst)) as out:
            out.execute("PRAGMA journal_mode=DELETE").fetchone()  # takes a copied -wal in
            out.execute("SELECT count(*) FROM sqlite_master").fetchone()
    except (sqlite3.Error, OSError) as e:
        with contextlib.suppress(OSError):
            _drop(dst)
        raise Refused("unreadable") from e


def query_source(src: Path, work: Path, read) -> Any:
    """`read(connection)` on a source database: in place when that is safe (a copy of gigabytes would take too long),
    else on a copy in `work`. Raises Refused("unreadable")."""
    for _ in range(2):
        try:
            with _in_place(src) as conn:
                result = read(conn)
            return result
        except _Changed:
            continue
        except (_NotInPlace, sqlite3.Error, OSError):
            break
    with tempfile.TemporaryDirectory(dir=work) as tmp:
        copy = Path(tmp) / "state.db"
        copy_database(src, copy)
        try:
            with contextlib.closing(sqlite3.connect(copy)) as conn:
                return read(conn)
        except sqlite3.Error as e:
            raise Refused("unreadable") from e


# --- files


def load_yaml(text: str) -> dict:
    # The engine's own loader, so a file reads here as it did there. The engine itself does not depend on PyYAML.
    from hermes_yaml import safe_load  # noqa: PLC0415

    data = safe_load(text)
    if data is None:
        return {}
    if not isinstance(data, dict):
        raise ValueError("not a mapping")
    return data


def write_json(path: Path, value: Any) -> None:
    path.write_text(json.dumps(value, indent=2, default=str) + "\n", encoding="utf-8")


def json_line(value: Any) -> str:
    """One line of JSON. ASCII only: some line readers also cut at U+2028. Not a number (NaN) becomes null, since
    JavaScript cannot read it."""
    try:
        return json.dumps(value, separators=(",", ":"), allow_nan=False)
    except ValueError:
        return json.dumps(_finite(value), separators=(",", ":"), allow_nan=False)


def _finite(value: Any) -> Any:
    if isinstance(value, float):
        return value if value - value == 0 else None
    if isinstance(value, dict):
        return {k: _finite(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_finite(v) for v in value]
    return value


_ENV_LINE = re.compile(
    r"""^[ \t]*(?:export[ \t]+)?([\w.-]+)[ \t]*=[ \t]*(?:'([^']*)'|"((?:\\.|[^"\\])*)"|([^\n]*))""", re.M | re.S
)


def parse_env(text: str) -> dict[str, str]:
    env: dict[str, str] = {}
    for m in _ENV_LINE.finditer(text.replace("\r\n", "\n")):
        name, single, double, bare = m.groups()
        if single is not None:
            env[name] = single
            continue
        if double is not None:
            value = re.sub(r"\\(.)", lambda e: {"n": "\n", "t": "\t", "r": "\r"}.get(e[1], e[1]), double, flags=re.S)
        else:
            value = re.sub(r"(^|\s)#.*", "", bare).strip()
        env[name] = _REF.sub(lambda r: env.get(_ref_name(r[1]), r[0]), value)
    return env


# --- secrets

# Anywhere in a name, and only as a whole part of it (DB_PASS, X-Auth, githubPat; not "path" or "author").
_LONG_NAMES = re.compile(r"key|token|secret|password|authorization|passwd|passphrase|cookie|credential", re.I)
_SHORT_NAMES = {"pass", "pwd", "pw", "pat", "pin", "passcode", "auth", "sig", "signature"}
# Glued to another word: PGPASS, MYSQLPWD. "compat" is taken for one too; better that than a secret that gets out.
_GLUED_ENDS = ("pass", "pwd", "pat")
_LIMITS = {"max", "min", "limit", "cap", "budget", "count", "per", "window"}
# {"auth": "oauth"} and {"type": "basic"} say how to sign in, not with what.
_KIND_NAMES = {"auth", "type", "scheme"}
_KINDS = {"oauth", "oauth2", "basic", "bearer", "header", "none"}
# The name in {"key": "LOG_LEVEL", "value": "info"}.
_LABEL = re.compile(r"[A-Z][A-Za-z0-9]*(?:[_-][A-Za-z0-9]+)*")
_REF = re.compile(r"\$\{([^}]+)\}")
# The engine fills these in itself; they are not variables of `.env`.
_CONTEXT_REFS = {"userHome", "workspaceFolder", "workspaceFolderBasename", "pathSeparator", "/"}

# Known key formats, under any name.
_KEY_TEXT = re.compile(
    r"\b(?:sk|pk|rk)[-_][\w-]{12,}|\bgh[pousr]_\w{16,}|\bgithub_pat_\w{16,}|\bglpat-[\w-]{16,}|\bxox[a-z]-[\w-]{8,}"
    r"|\bntn_\w{16,}|\bsecret_\w{16,}|\bAIza[\w-]{20,}|\bAKIA\w{12,}|\beyJ[\w-]{8,}|\b\d{6,}:[\w-]{30,}"
    r"|-----BEGIN [A-Z ]*PRIVATE KEY|\b(?:bearer|basic)\s+[^\s$]"
    , re.I
)
# Each gives a name and the start of its value. No match may begin inside a run of letters that another try has read
# already, nor read a long value: the time must not grow with the square of the length.
# NAME=value, "name": "value", Name: value
_ASSIGNED = re.compile(r"""(?<![\w.-])([\w.-]+)(?:\\*["']\s*:|\s*=|:\s)(?=\s*\\*["']?([^\s"',}\\]{1,64}))""")
_HEADER = re.compile(r"^([\w-]+):(?!//|\d+(?:/|$))(\S{1,64})")  # Name:value, but not image:80
_FLAG_VALUE = re.compile(r"(?<!\S)((?!--?no-)--?[\w-]+)\s+(?=(\S{1,64}))")  # --name value
_FLAG = re.compile(r"(?!--?no-)--?[\w-]+")
# Some servers are opened by nothing but an id like this in their address.
_UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", re.I)
_URL = re.compile(r"[a-z][a-z0-9+.-]{0,30}://[^\s\"'<>]+", re.I)


def _parts(name: str) -> set[str]:
    words = re.split(r"[\W_]+", re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", name))
    return {w.lower().rstrip("0123456789") for w in words}


def is_secret_name(name: str) -> bool:
    """The one rule for names: of settings, variables, headers, flags and what stands in a query."""
    if _LONG_NAMES.search(name):
        return True
    return any(part in _SHORT_NAMES or part.endswith(_GLUED_ENDS) for part in _parts(name))


def _is_secret_pair(name: str, value: Any) -> bool:
    """Whether `name` makes `value` a secret. `max_tokens: 4096` is a limit, not a token."""
    if not is_secret_name(name):
        return False
    return not (re.fullmatch(r"[\d.]+", str(value)) and "token" in name.lower() and not _LIMITS.isdisjoint(_parts(name)))


def _is_opaque(text: str) -> bool:
    """A long run of letters and digits that no one typed as a word."""
    if re.fullmatch(r"[0-9a-fA-F]{32,}", text):
        return True
    return re.fullmatch(r"[\w-]{20,}", text) is not None and all(re.search(c, text) for c in ("[a-z]", "[A-Z]", "[0-9]"))


def _is_secret_url(url: str) -> bool:
    try:
        parts = urlsplit(url)
        # A web address needs no user name, so one there is a token; `ssh://git@host` is not.
        if parts.password or (parts.username and parts.scheme.lower() in ("http", "https")):
            return True
        pairs = parse_qsl(parts.query) + parse_qsl(parts.fragment)
    except ValueError:
        return True
    if any(_is_secret_pair(name, value) or _is_opaque(value) for name, value in pairs):
        return True
    return any(_is_opaque(piece) or _UUID.search(piece) for piece in map(unquote, parts.path.split("/")))


def is_secret_text(text: str) -> bool:
    """Whether a value holds a secret whatever its name says."""
    if _KEY_TEXT.search(text) or _is_opaque(text.strip()):
        return True
    if any(_is_secret_url(u) for u in _URL.findall(text)):
        return True
    text = _URL.sub(" ", text)
    return any(_is_secret_pair(*m.groups()) for form in (_ASSIGNED, _HEADER, _FLAG_VALUE) for m in form.finditer(text))


def _ref_name(body: str) -> str:
    body = body.strip()
    return body[4:].strip() if body.startswith("env:") else body


def settle_secrets(value: Any, env: dict[str, str], with_keys: bool) -> tuple[Any, list[str]]:
    """`value` as it may leave the source, and the dotted places that are null because their secret is missing.

    Without keys every value with a secret becomes null as a whole, also one that a `${NAME}` takes from the agent's
    `.env`. With keys these references are filled in, because that `.env` does not come along; one that has no value
    is still missing. A value is secret by its name, or by what it looks like (`--token=…`, `?api_key=`, user:pass@)."""
    missing: list[str] = []

    def lost(path: tuple[str, ...]) -> None:
        missing.append(".".join(path))

    def text(v: str, path: tuple[str, ...], secret: bool) -> str | None:
        refs = [n for n in map(_ref_name, _REF.findall(v)) if n not in _CONTEXT_REFS]
        unset = any(not env.get(n) and (secret or is_secret_name(n)) for n in refs)
        filled = any(env.get(n) for n in refs)
        if unset or (not with_keys and (filled or (secret and v.strip()) or is_secret_text(v))):
            lost(path)
            return None
        return _REF.sub(lambda m: env.get(_ref_name(m[1])) or m[0], v)

    def walk(v: Any, path: tuple[str, ...], secret: bool) -> Any:
        if isinstance(v, dict):
            same = {str(k).lower(): x for k, x in v.items()}
            # {"name": "API_TOKEN", "value": "abc"}; `key` is then a name too, not a key
            labels = [x for x in (same.get("name"), same.get("key")) if isinstance(x, str)] if "value" in same else []
            out = {}
            for k, x in v.items():
                name, low = str(k), str(k).lower()
                if low == "value":
                    own = any(_is_secret_pair(label, x) for label in labels)
                elif low == "key" and isinstance(x, str) and labels:
                    own = not (is_secret_name(x) or _LABEL.fullmatch(x))
                else:
                    own = _is_secret_pair(name, x)
                kind = low in _KIND_NAMES and isinstance(x, str) and x.lower() in _KINDS
                out[name] = walk(x, (*path, name), (secret or own) and not kind)
            return out
        if isinstance(v, list):
            out = []
            for i, x in enumerate(v):
                # ["--token", "abc"], also when the value looks like a flag itself
                after_flag = i > 0 and isinstance(v[i - 1], str) and _FLAG.fullmatch(v[i - 1]) is not None and _is_secret_pair(v[i - 1], x)
                out.append(walk(x, (*path, str(i)), secret or after_flag))
            return out
        if isinstance(v, str):
            return text(v, path, secret)
        if secret and not with_keys and v is not None and not isinstance(v, bool):
            lost(path)
            return None
        return v

    return walk(value, (), False), missing


# --- parts of a source


class Problems(list):
    """Codes of the parts that could not be read. The rest goes on."""

    @contextlib.contextmanager
    def part(self, code: str) -> Iterator[None]:
        try:
            yield
        except ImportError:  # the wrong Python, not a damaged source
            raise
        except Exception:  # noqa: BLE001 - a damaged part must never hide the others
            if code not in self:
                self.append(code)


def homes() -> set[str]:
    """What `~` can mean in the source: HOME may be a stand-in here, so the account's own home counts too."""
    return {os.path.expanduser("~"), pwd.getpwuid(os.getuid()).pw_dir}


def read_text(path: Path) -> str:
    """The file's text, or "" when there is none. Broken text raises: a guess would change what was written."""
    try:
        return path.read_bytes().decode("utf-8-sig")
    except FileNotFoundError:
        return ""


def texts_in(value: Any) -> Iterator[str]:
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for v in value.values():
            yield from texts_in(v)
    elif isinstance(value, list):
        for v in value:
            yield from texts_in(v)


def time_or_zero(value: Any) -> float:
    """Seconds, or 0 for what is no time: a damaged page can leave any number there."""
    return float(value) if isinstance(value, (int, float)) and 0 < value < 1e11 else 0.0


def names_folder(value: Any, folders: list[Path], variables: list[str]) -> bool:
    """Whether any text in `value` names one of `folders`, or a place in it, also through `~` or a variable for it."""
    places = {form for v in variables for form in (f"${v}", f"${{{v}}}")}
    for folder in {f for given in folders for f in (given, given.resolve())}:
        places.add(str(folder))
        for home in homes():
            if folder.is_relative_to(home) and str(folder) != home:
                places |= {f"{h}/{folder.relative_to(home)}" for h in ("~", "$HOME", "${HOME}", "${userHome}")}
    inside = re.compile(r"(?<![\w.-])(?:" + "|".join(map(re.escape, sorted(places))) + r")(?![\w.-])")
    return any(inside.search(t) for t in texts_in(value))


@contextlib.contextmanager
def _whole_or_none(target: Path) -> Iterator[None]:
    """A copy that fails leaves nothing: a file that was cut short would be taken for the whole one."""
    try:
        yield
    except BaseException:
        target.unlink(missing_ok=True)
        raise


def copy_if_there(src: Path, dst: Path) -> None:
    if src.exists():
        with _whole_or_none(dst):
            dst.write_bytes(src.read_bytes())


def copy_file(src: str | Path, target: Path) -> None:
    with _whole_or_none(target):
        shutil.copyfile(src, target)
        os.chmod(target, stat.S_IMODE(os.stat(src).st_mode) & 0o700 | 0o600)


def part_of(out: Path) -> Path:
    """Where `out` is written until it is whole. Each helper has its own: one that the app left behind may still write."""
    return out.with_name(f"{out.name}.{os.getpid()}.part")


# --- skills

# As the engine looks for skills (agent/skill_utils.py).
_NO_SKILLS_IN = {
    ".git", ".github", ".hub", ".archive", ".curator_backups", ".locks", ".hermes-dist", ".venv", "venv",
    "node_modules", "site-packages", "__pycache__", ".tox", ".nox", ".pytest_cache", ".mypy_cache", ".ruff_cache",
}
_SKILL_PARTS = {"references", "templates", "assets", "scripts"}
_SKILL_DEPTH = 8
_LINKED_DEPTH = 3  # a folder linked into skills/ can be someone's whole home


@dataclass(frozen=True)
class Skill:
    id: str  # its folder under skills/, as "category/name"
    name: str
    dir: Path
    bundled: bool = False  # shipped with the engine and not changed


def find_skills(root: Path, problems: Problems, nested: bool = True) -> list[Skill]:
    """`nested`: whether a folder below a skill can hold another one."""
    if not root.exists():
        return []
    skills: list[Skill] = []
    seen: set[str] = set()

    def walk(folder: Path, parts: tuple[str, ...], depth: int, in_skill: bool) -> None:
        # Linked folders are followed, as the engine does, but each real one is read once: a loop ends.
        real = os.path.realpath(folder)
        if real in seen or depth < 0:
            return
        seen.add(real)
        entries: list[os.DirEntry] = []
        with problems.part("skills"):
            entries = sorted(os.scandir(folder), key=lambda e: (e.is_symlink(), e.name))
        is_skill = (folder / "SKILL.md").is_file()
        if is_skill and parts:
            with problems.part("skills"):
                name = _skill_name(folder / "SKILL.md") or parts[-1]
                skills.append(Skill("/".join(parts), name, folder))
                if not nested:
                    return
        for e in entries:
            # isdir, not e.is_dir(): that raises on a link to itself
            if not os.path.isdir(e.path) or e.name in _NO_SKILLS_IN or (is_skill and e.name in _SKILL_PARTS):
                continue
            linked = e.is_symlink()
            if not (linked and (in_skill or is_skill)):  # out of a skill no link is followed
                walk(folder / e.name, (*parts, e.name), min(depth - 1, _LINKED_DEPTH) if linked else depth - 1, in_skill or is_skill)

    walk(root, (), _SKILL_DEPTH, False)
    return sorted(skills, key=lambda s: s.id)


def _skill_name(skill_md: Path) -> str:
    """The `name:` of its frontmatter, read as the engine reads it."""
    lines = [line.strip() for line in skill_md.read_text(encoding="utf-8-sig", errors="replace")[:4000].split("\n")]
    if "---" not in lines:
        return ""
    block = lines[lines.index("---") + 1:]
    block = block[:block.index("---")] if "---" in block else block
    names = (line.split(":", 1)[1].strip().strip("\"'") for line in block if line.startswith("name:"))
    return next((n for n in names if n), "")


def stage_skills(skills: list[Skill], out: Path, problems: Problems) -> list[dict[str, str]]:
    """Copies every skill but the unchanged bundled ones, which the new engine ships itself. Returns what stayed behind."""
    out.mkdir()
    left_out = []
    for skill in skills:
        target = out / skill.id
        if skill.bundled or target.exists():  # it came along inside another skill
            continue
        lost: list[Path] = []
        with problems.part("skills"):
            target.parent.mkdir(parents=True, exist_ok=True)
            _copy_skill(skill.dir, target, Path(os.path.realpath(skill.dir)), problems, lost)
        paths = sorted(p.relative_to(target).as_posix() for p in lost)
        if not (target / "SKILL.md").is_file():
            shutil.rmtree(target, ignore_errors=True)
            paths = ["SKILL.md"]
        left_out += [{"skill": skill.id, "path": p} for p in paths]
    return left_out


def _copy_skill(folder: Path, target: Path, root: Path, problems: Problems, lost: list[Path]) -> None:
    """`lost` gets the places in the copy where something is missing."""
    target.mkdir()
    for e in os.scandir(folder):
        copied = False
        with problems.part("skills"):
            mode = e.stat(follow_symlinks=False).st_mode
            if stat.S_ISLNK(mode):
                # Kept as a link, so a loop cannot grow; one that leaves the skill or leads nowhere stays behind.
                real = Path(os.path.realpath(e.path))
                if real.is_relative_to(root) and real.exists():
                    (target / e.name).symlink_to(os.path.relpath(real, os.path.realpath(folder)))
                    copied = True
            elif stat.S_ISDIR(mode):
                _copy_skill(Path(e.path), target / e.name, root, problems, lost)
                copied = True
            elif stat.S_ISREG(mode):  # a pipe would block for ever
                copy_file(e.path, target / e.name)
                copied = True
        if not copied:
            lost.append(target / e.name)


# --- the engine


def isolate_engine(home: Path) -> None:
    """Before the first import of the engine: `home` is its home, whatever the caller's environment says. The source
    is then never the active one, and nothing is made in it."""
    for name in [n for n in os.environ if n.startswith("HERMES_")]:
        del os.environ[name]
    os.environ["HERMES_HOME"] = str(home)


def engine_schema() -> int:
    from persistence.sqlite._schema_ddl import SCHEMA_VERSION  # noqa: PLC0415

    return int(SCHEMA_VERSION)


def retired_prefix() -> str:
    from persistence.sqlite.conversation._store.retirement import RETIRED_PREFIX  # noqa: PLC0415

    return str(RETIRED_PREFIX)
