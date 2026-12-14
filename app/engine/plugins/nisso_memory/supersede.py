# Ported from Marveen (https://github.com/Szotasz/marveen), MIT License,
# Copyright (c) 2026 Szotasz. See LICENSE-MARVEEN. Changes: Python port of src/memory-supersede.ts; English SUPERSEDES marker and partial words added, a guest's marker replaces only its own.
"""Text markers that say a memory replaces an older one: ``FELÜLÍRJA #id`` (Hungarian) / ``SUPERSEDES #id``.

The free-text marker is read for LINKS only. It never hides, moves or retracts a row: the explicit
replacement is a save with ``supersedes: [ids]``. A partial reference ("… point 2", in either language) is a link, never a replacement: the parts of the older row that still stand stay.
"""

from __future__ import annotations

import re

# keyword, optional article, optional '#', the id. The id must not run on into a time, a decimal or
# a date ("FELULIRJA a 20:35-os allapotot" names a time, not row 20); a colon that ends the marker
# ("FELULIRJA 1345: ...") is fine.
_REF_RX = re.compile(
    r"(?:fel[uü]l[ií]rja\s+(?:az?\s+)?|supersedes\s+(?:(?:memory|the|row)\s+){0,3})#?(\d{1,7})(?!\d)(?![:.,-]\d)",
    re.IGNORECASE)
# The text after the id that decides full vs partial: up to 60 characters, cut at a line break or at
# the NEXT marker, so one reference's tail never reads the next one's words.
_TAIL_LEN = 60
_NEXT_MARKER_RX = re.compile(r"fel[uü]l[ií]rja|supersedes", re.IGNORECASE)
# Words that make the reference partial when they follow the id closely: a point, part, section,
# paragraph, or a single claim, reading or sentence (Hungarian as in Marveen, plus English words).
_PARTIAL_RX = re.compile(
    r"pont|r[eé]sz|szakasz|bekezd|[aá]ll[ií]t[aá]s|[eé]rtelmez|mondat"
    r"|\b(?:points?|parts?|sections?|paragraphs?|claims?|sentences?|clauses?|items?)\b", re.IGNORECASE)
# A quoted fragment before the first colon or semicolon names a piece of the row, not the whole row.
_QUOTE_RX = re.compile("['\"‘’“”„]")


def _tail(content: str, start: int) -> str:
    tail = content[start:start + _TAIL_LEN]
    nl = tail.find("\n")
    if nl >= 0:
        tail = tail[:nl]
    m = _NEXT_MARKER_RX.search(tail)
    if m:
        tail = tail[:m.start()]
    return tail


def _is_partial(tail: str) -> bool:
    if _PARTIAL_RX.search(tail):
        return True
    head = re.split(r"[:;]", tail, maxsplit=1)[0]
    return bool(_QUOTE_RX.search(head))


def parse_marker_refs(self_id: int, content: str) -> list[tuple[int, bool]]:
    """``(id, partial)`` for each row the text says it replaces, in written order. A reference to
    itself or to a NEWER id is not a replacement (an in-place note, or a typo) and is dropped."""
    out: list[tuple[int, bool]] = []
    seen: set[int] = set()
    for m in _REF_RX.finditer(content):
        i = int(m.group(1))
        if not i > 0 or i >= self_id or i in seen:
            continue
        seen.add(i)
        out.append((i, _is_partial(_tail(content, m.end()))))
    return out


def supersessions(store) -> dict:
    """``{"superseded_by": {older id: NEWEST full replacement}, "refs": {newer id: [(id, partial)]}}``.
    Only references to rows that exist count, and a guest's only to its own. Links only: nothing is hidden."""
    rows = store.query("SELECT id, content, author FROM memories WHERE content LIKE '%fel_l_rja%' OR content LIKE '%supersedes%'")
    superseded_by: dict[int, int] = {}
    refs: dict[int, list[tuple[int, bool]]] = {}
    for r in rows:
        found = [x for x in parse_marker_refs(r["id"], r["content"])
                 if store.query("SELECT 1 FROM memories WHERE id = ? AND (? IS NULL OR author = ?)",
                                (x[0], r["author"], r["author"]))]
        if not found:
            continue
        refs[r["id"]] = found
        for i, partial in found:
            if partial:
                continue
            prev = superseded_by.get(i)
            if prev is None or r["id"] > prev:
                superseded_by[i] = r["id"]
    return {"superseded_by": superseded_by, "refs": refs}
