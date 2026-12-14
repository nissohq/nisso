"""Task 4: Hungarian + English date grammar (ported from Marveen src/date-range.ts)."""

from __future__ import annotations

from datetime import datetime
from zoneinfo import ZoneInfo

import pytest

from nisso_memory.dates import DATE_FORMS, DateFilterError, parse_date_expr, resolve_filter

TZ = "Europe/Budapest"
NOW = int(datetime(2026, 12, 10, 12, 0, tzinfo=ZoneInfo(TZ)).timestamp())  # a Thursday

CASES = [
    # ISO forms
    ("2026-11-05", ("2026-11-05", "2026-11-05")),
    ("2026-11-01 - 2026-11-05", ("2026-11-01", "2026-11-05")),
    ("2026-11-01–2026-11-05", ("2026-11-01", "2026-11-05")),
    # relative days, hu with and without accents, en
    ("ma", ("2026-12-10", "2026-12-10")),
    ("Today", ("2026-12-10", "2026-12-10")),
    ("tegnap", ("2026-12-09", "2026-12-09")),
    ("yesterday", ("2026-12-09", "2026-12-09")),
    ("tegnapelőtt", ("2026-12-08", "2026-12-08")),
    ("tegnapelott", ("2026-12-08", "2026-12-08")),
    ("day before yesterday", ("2026-12-08", "2026-12-08")),
    # weekdays: the last occurrence strictly before today
    ("hétfő", ("2026-12-07", "2026-12-07")),
    ("hetfo", ("2026-12-07", "2026-12-07")),
    ("múlt péntek", ("2026-12-04", "2026-12-04")),
    ("előző vasárnap", ("2026-12-06", "2026-12-06")),
    ("csütörtök", ("2026-12-03", "2026-12-03")),
    ("monday", ("2026-12-07", "2026-12-07")),
    ("last Friday", ("2026-12-04", "2026-12-04")),
    ("thursday", ("2026-12-03", "2026-12-03")),
    # N days / weeks ago
    ("3 nap", ("2026-12-07", "2026-12-07")),
    ("3 napja", ("2026-12-07", "2026-12-07")),
    ("3 nappal ezelőtt", ("2026-12-07", "2026-12-07")),
    ("3 days", ("2026-12-07", "2026-12-07")),
    ("3 days ago", ("2026-12-07", "2026-12-07")),
    ("1 day ago", ("2026-12-09", "2026-12-09")),
    ("2 hete", ("2026-11-26", "2026-12-02")),
    ("2 weeks ago", ("2026-11-26", "2026-12-02")),
    # weeks and months
    ("ezen a héten", ("2026-12-07", "2026-12-10")),
    ("this week", ("2026-12-07", "2026-12-10")),
    ("múlt héten", ("2026-11-30", "2026-12-06")),
    ("mult heten", ("2026-11-30", "2026-12-06")),
    ("last week", ("2026-11-30", "2026-12-06")),
    ("ebben a hónapban", ("2026-12-01", "2026-12-10")),
    ("this month", ("2026-12-01", "2026-12-10")),
    ("múlt hónapban", ("2026-11-01", "2026-11-30")),
    ("last month", ("2026-11-01", "2026-11-30")),
    ("utolsó 7 nap", ("2026-12-03", "2026-12-10")),
    ("elmúlt 7 nap", ("2026-12-03", "2026-12-10")),
    ("last 7 days", ("2026-12-03", "2026-12-10")),
    ("past 7 days", ("2026-12-03", "2026-12-10")),
    # month names
    ("október", ("2026-10-01", "2026-10-31")),
    ("októberben", ("2026-10-01", "2026-10-31")),
    ("October", ("2026-10-01", "2026-10-31")),
    ("in october", ("2026-10-01", "2026-10-31")),
    ("február", ("2026-02-01", "2026-02-28")),
    ("március 15", ("2026-03-15", "2026-03-15")),
    ("marcius 15", ("2026-03-15", "2026-03-15")),
    ("march 15", ("2026-03-15", "2026-03-15")),
    ("dec 3", ("2026-12-03", "2026-12-03")),
    ("május 1", ("2026-05-01", "2026-05-01")),
    ("may 1", ("2026-05-01", "2026-05-01")),
    ("sept 9", ("2026-09-09", "2026-09-09")),
    ("szept 9", ("2026-09-09", "2026-09-09")),
    ("november első hét", ("2026-11-02", "2026-11-08")),
    ("november utolsó hét", ("2026-11-24", "2026-11-30")),
]


@pytest.mark.parametrize("expr,expected", CASES)
def test_parse(expr, expected):
    assert parse_date_expr(expr, NOW, TZ) == expected


@pytest.mark.parametrize("expr", ["holnapután", "blah", "", "next week", "2026/12/01"])
def test_unknown_is_none(expr):
    assert parse_date_expr(expr, NOW, TZ) is None


def _ts(y, m, d, h=0, mi=0, s=0):
    return int(datetime(y, m, d, h, mi, s, tzinfo=ZoneInfo(TZ)).timestamp())


def test_resolve_none_when_empty():
    assert resolve_filter(None, None, None, NOW, TZ) is None
    assert resolve_filter("", " ", None, NOW, TZ) is None


def test_resolve_day_bounds():
    assert resolve_filter("tegnap", None, None, NOW, TZ) == (_ts(2026, 12, 9), _ts(2026, 12, 9, 23, 59, 59))


def test_resolve_since_until():
    assert resolve_filter(None, "múlt héten", "tegnap", NOW, TZ) == (_ts(2026, 11, 30), _ts(2026, 12, 9, 23, 59, 59))
    lo, hi = resolve_filter(None, "2026-12-01", None, NOW, TZ)
    assert lo == _ts(2026, 12, 1) and hi > NOW * 100
    lo, hi = resolve_filter(None, None, "2026-12-01", NOW, TZ)
    assert lo == 0 and hi == _ts(2026, 12, 1, 23, 59, 59)


def test_reversed_range_is_error():
    with pytest.raises(DateFilterError, match="Empty range"):
        resolve_filter("2026-11-05 - 2026-11-01", None, None, NOW, TZ)
    with pytest.raises(DateFilterError):
        resolve_filter(None, "ma", "tegnap", NOW, TZ)


def test_date_mixed_with_since_is_error():
    with pytest.raises(DateFilterError, match="cannot be combined"):
        resolve_filter("ma", "tegnap", None, NOW, TZ)


def test_unknown_and_impossible_are_errors_listing_forms():
    with pytest.raises(DateFilterError) as e:
        resolve_filter("holnapután", None, None, NOW, TZ)
    assert DATE_FORMS in str(e.value)
    with pytest.raises(DateFilterError):
        resolve_filter("2026-02-31", None, None, NOW, TZ)
    with pytest.raises(DateFilterError):
        resolve_filter("február 30", None, None, NOW, TZ)


def test_dst_day_is_25_hours():
    lo, hi = resolve_filter("2026-10-25", None, None, NOW, TZ)
    assert hi - lo + 1 == 25 * 3600
    lo, hi = resolve_filter("2026-03-29", None, None, NOW, TZ)
    assert hi - lo + 1 == 23 * 3600


def test_forms_list_both_languages():
    for word in ("tegnap", "yesterday", "mult heten", "last week", "utolso N nap", "last N days"):
        assert word in DATE_FORMS
    assert DATE_FORMS.isascii()


def test_other_timezone():
    # 23:30 UTC on 12-10 is already 12-11 in Budapest.
    now = int(datetime(2026, 12, 10, 23, 30, tzinfo=ZoneInfo("UTC")).timestamp())
    assert parse_date_expr("ma", now, "UTC") == ("2026-12-10", "2026-12-10")
    assert parse_date_expr("ma", now, TZ) == ("2026-12-11", "2026-12-11")
