# Ported from Marveen (https://github.com/Szotasz/marveen), MIT License,
# Copyright (c) 2026 Szotasz. See LICENSE-MARVEEN. Changes: Python port of src/date-range.ts with zoneinfo; English forms added.
"""Date expressions for memory filters, Hungarian and English.

``parse_date_expr`` turns an expression (``tegnap``, ``last week``, ``2026-11-01 - 2026-11-05``…)
into inclusive YYYY-MM-DD bounds on the install-zone calendar. ``resolve_filter`` turns the
``date`` / ``since`` / ``until`` tool arguments into unix-second bounds. Nothing is ignored
silently: an unknown or impossible expression is an error.
"""

from __future__ import annotations

import re
from datetime import date as _date, datetime, timedelta
from zoneinfo import ZoneInfo

DEFAULT_TZ = "UTC"  # only for direct calls: the provider and the CLI always pass the install's zone (config.resolve_tz)

# Month names: full names before abbreviations, so "december 3" never matches as "dec".
_MONTHS: dict[str, int] = {
    # Hungarian (accent-folded), as in Marveen
    "januar": 1, "februar": 2, "marcius": 3, "aprilis": 4, "majus": 5, "junius": 6,
    "julius": 7, "augusztus": 8, "szeptember": 9, "oktober": 10, "november": 11, "december": 12,
    # English
    "january": 1, "february": 2, "march": 3, "april": 4, "may": 5, "june": 6,
    "july": 7, "august": 8, "september": 9, "october": 10,
    # Hungarian abbreviations, as in Marveen
    "jan": 1, "feb": 2, "mar": 3, "apr": 4, "maj": 5, "jun": 6,
    "jul": 7, "aug": 8, "szept": 9, "okt": 10, "nov": 11, "dec": 12,
    # English abbreviations not already listed
    "sept": 9, "sep": 9, "oct": 10,
}

# Python weekday(): Monday = 0 … Sunday = 6.
_DAYS: dict[str, int] = {
    "hetfo": 0, "kedd": 1, "szerda": 2, "csutortok": 3, "pentek": 4, "szombat": 5, "vasarnap": 6,
    "monday": 0, "tuesday": 1, "wednesday": 2, "thursday": 3, "friday": 4, "saturday": 5, "sunday": 6,
}

_WEEK_ORDINALS = {"elso": 0, "masodik": 1, "harmadik": 2, "negyedik": 3,
                  "first": 0, "second": 1, "third": 2, "fourth": 3}

# The forms the date filter understands, for error messages (ASCII, both languages).
DATE_FORMS = (
    "YYYY-MM-DD, YYYY-MM-DD - YYYY-MM-DD, "
    "ma/today, tegnap/yesterday, tegnapelott/day before yesterday, "
    "hetfo..vasarnap/monday..sunday, mult heten/last week, ezen a heten/this week, "
    "mult honapban/last month, ebben a honapban/this month, "
    "N nap/N days (ago), N het/N weeks (ago), utolso N nap/last N days, "
    "<honap> <nap>/<month> <day>, <honap>/<month> (e.g. oktober, october)"
)

_ISO_DAY = re.compile(r"^(\d{4})-(\d{2})-(\d{2})$")
_ISO_RANGE = re.compile(r"^(\d{4}-\d{2}-\d{2})\s*[-–]\s*(\d{4}-\d{2}-\d{2})$")

TS_MIN = 0
TS_MAX = 253_402_300_799  # 9999-12-31T23:59:59Z


class DateFilterError(ValueError):
    """An unknown, impossible or contradictory date filter."""


def _strip_accents(s: str) -> str:
    for a, b in (("á", "a"), ("é", "e"), ("í", "i"), ("ó", "o"), ("ö", "o"), ("ő", "o"),
                 ("ú", "u"), ("ü", "u"), ("ű", "u")):
        s = s.replace(a, b)
    return s


def _today(now: int, tz: str) -> _date:
    return datetime.fromtimestamp(now, ZoneInfo(tz)).date()


def _start_of_week(d: _date) -> _date:
    return d - timedelta(days=d.weekday())


def _end_of_month(d: _date) -> _date:
    nxt = _date(d.year + (d.month == 12), d.month % 12 + 1, 1)
    return nxt - timedelta(days=1)


def _last_occurrence(target: int, today: _date) -> _date:
    diff = today.weekday() - target
    if diff <= 0:
        diff += 7
    return today - timedelta(days=diff)


def _iso(d: _date) -> str:
    return d.isoformat()


def _pair(a: _date, b: _date) -> tuple[str, str]:
    return _iso(a), _iso(b)


def parse_date_expr(text: str, now: int, tz: str = DEFAULT_TZ) -> tuple[str, str] | None:
    """Inclusive (from, to) YYYY-MM-DD bounds of an expression, or None if it is not one."""
    raw = (text or "").strip()
    s = re.sub(r"\s+", " ", _strip_accents(raw.lower()))
    today = _today(now, tz)

    if _ISO_DAY.match(raw):
        return raw, raw
    m = _ISO_RANGE.match(raw)
    if m:
        return m.group(1), m.group(2)

    if s in ("ma", "today"):
        return _pair(today, today)
    if s in ("tegnap", "yesterday"):
        d = today - timedelta(days=1)
        return _pair(d, d)
    if s in ("tegnapelott", "day before yesterday"):
        d = today - timedelta(days=2)
        return _pair(d, d)

    for name, dow in _DAYS.items():
        if s in (name, f"mult {name}", f"elozo {name}", f"last {name}"):
            d = _last_occurrence(dow, today)
            return _pair(d, d)

    m = re.match(r"^(\d+)\s*(?:nap(?:ja|pal?\s+ezelott)?|days?(?:\s+ago)?)$", s)
    if m:
        d = today - timedelta(days=int(m.group(1)))
        return _pair(d, d)

    m = re.match(r"^(\d+)\s*(?:het(?:e|tel?\s+ezelott)?|weeks?(?:\s+ago)?)$", s)
    if m:
        start = today - timedelta(days=int(m.group(1)) * 7)
        end = start + timedelta(days=6)
        return _pair(start, min(end, today))

    if s in ("ezen a heten", "ez a het", "this week"):
        return _pair(_start_of_week(today), today)
    if s in ("mult heten", "elozo het", "last week"):
        start = _start_of_week(today - timedelta(days=7))
        return _pair(start, start + timedelta(days=6))

    if s in ("ebben a honapban", "ez a honap", "this month"):
        return _pair(today.replace(day=1), today)
    if s in ("mult honapban", "elozo honap", "last month"):
        prev = today.replace(day=1) - timedelta(days=1)
        return _pair(prev.replace(day=1), prev)

    m = re.match(r"^(?:utolso|elmult|last|past)\s+(\d+)\s*(?:nap|days?)$", s)
    if m:
        return _pair(today - timedelta(days=int(m.group(1))), today)

    year = today.year
    for name, num in _MONTHS.items():
        month_start = _date(year, num, 1)
        month_end = _end_of_month(month_start)
        wm = re.search(rf"{name}\s+(elso|masodik|harmadik|negyedik|utolso|first|second|third|fourth|last)\s+(?:het|week)", s)
        if wm:
            if wm.group(1) in ("utolso", "last"):
                return _pair(month_end - timedelta(days=6), month_end)
            week_start = _start_of_week(month_start)
            if week_start < month_start:
                week_start += timedelta(days=7)
            start = week_start + timedelta(days=7 * _WEEK_ORDINALS[wm.group(1)])
            return _pair(start, min(start + timedelta(days=6), month_end))

        dm = re.search(rf"{name}\s+(\d{{1,2}})", s)
        if dm:
            d = f"{year}-{num:02d}-{int(dm.group(1)):02d}"
            return d, d

        if s in (name, f"{name}ban", f"{name}ben", f"in {name}"):
            return _pair(month_start, month_end)

    return None


def _is_real_day(s: str) -> bool:
    if not _ISO_DAY.match(s):
        return False
    try:
        _date.fromisoformat(s)
        return True
    except ValueError:
        return False


def day_bounds(day: str, tz: str = DEFAULT_TZ) -> tuple[int, int]:
    """Unix seconds of 00:00:00 and 23:59:59 of a YYYY-MM-DD day in the zone (DST-aware)."""
    d = _date.fromisoformat(day)
    z = ZoneInfo(tz)
    lo = int(datetime(d.year, d.month, d.day, 0, 0, 0, tzinfo=z).timestamp())
    hi = int(datetime(d.year, d.month, d.day, 23, 59, 59, tzinfo=z).timestamp())
    return lo, hi


def resolve_filter(date: str | None, since: str | None, until: str | None, now: int,
                   tz: str = DEFAULT_TZ) -> tuple[int, int] | None:
    """Unix-second bounds for the ``date`` / ``since`` / ``until`` arguments, None when none is given.

    ``date`` takes the whole grammar; ``since`` uses an expression's first day and ``until`` its
    last. Raises :class:`DateFilterError` on an unknown or impossible expression, a reversed
    range, or ``date`` mixed with ``since``/``until``."""
    date = (date or "").strip()
    since = (since or "").strip()
    until = (until or "").strip()
    if not date and not since and not until:
        return None
    if date and (since or until):
        raise DateFilterError("date cannot be combined with since/until: use date=<from> - <to>, or since and until")

    def bad(name: str, value: str) -> DateFilterError:
        return DateFilterError(f'Invalid {name} "{value}". Recognised forms: {DATE_FORMS}')

    lo_day: str | None = None
    hi_day: str | None = None
    if date:
        r = parse_date_expr(date, now, tz)
        if r is None:
            raise bad("date", date)
        lo_day, hi_day = r
    else:
        if since:
            r = parse_date_expr(since, now, tz)
            if r is None:
                raise bad("since", since)
            lo_day = r[0]
        if until:
            r = parse_date_expr(until, now, tz)
            if r is None:
                raise bad("until", until)
            hi_day = r[1]
    for name, value in (("date/since", lo_day), ("date/until", hi_day)):
        if value is not None and not _is_real_day(value):
            raise bad(name, value)
    if lo_day is not None and hi_day is not None and lo_day > hi_day:
        raise DateFilterError(f"Empty range: {lo_day} is after {hi_day}")
    lo = TS_MIN if lo_day is None else day_bounds(lo_day, tz)[0]
    hi = TS_MAX if hi_day is None else day_bounds(hi_day, tz)[1]
    return lo, hi
