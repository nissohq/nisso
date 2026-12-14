# Ported from Marveen (https://github.com/Szotasz/marveen), MIT License,
# Copyright (c) 2026 Szotasz. See LICENSE-MARVEEN. Changes: Python port of src/memory-search-stopwords.ts; lists verbatim.
"""Filler words that must not carry a RELAXED memory search on their own.

The relaxed pass ORs the query's tokens together, each as a prefix match. Measured on
Marveen's live store: ``zebra a hogy nem`` returned ~50 rows, none about zebras; every row
came from ``a*``, ``hogy*`` and ``nem*``. This list applies ONLY to the relaxed pass; the
strict (AND) pass keeps every token. Entries are accent-free and lowercase; tokens are
folded the same way FTS5 unicode61 folds them. Deliberately limited to function words,
pronouns, question words, auxiliaries and postpositions.
"""

from __future__ import annotations

import unicodedata

HU = """
a az egy es is de meg mar csak vagy mint ha mert hogy nem sem se ne
ez azt ezt azok ezek annak ennek arra erre abban ebben azon ezen ami amit amely
amelyik aki akit amikor ahol ahogy amig mig
van volt lesz lett nincs nincsen vannak voltak lesznek legyen
kell kellett lehet lehetne
ilyen olyan itt ott most akkor majd meg pedig tehat igy ugy
mi mit mik ki kit kik hol hova honnan mikor miert hogyan meddig mennyi mennyit melyik milyen mivel minek
igen talan persze
en te o mi ti ok engem teged ot nekem neked neki nekunk velem veled vele
el be fel le ra at ki
alatt felett utan elott kozott mellett nelkul miatt ellen szerint soran
minden valami valamit semmi senki nagyon
"""

EN = """
a an the and or but if of to in on at by for with from as into over about than then so
is are was were be been being am do does did done has have had
it its this that these those there here
what which who whom whose when where why how
not no yes
i you he she we they me my our your his her their them us
can could should would will shall may might must
any some all too very just also only
"""

STOPWORDS: frozenset[str] = frozenset(w for w in f"{HU} {EN}".split() if w)


def fold(token: str) -> str:
    """Lowercase and strip diacritics, the same folding FTS5 unicode61 applies."""
    return "".join(ch for ch in unicodedata.normalize("NFD", token.lower()) if not unicodedata.combining(ch))


def is_stopword(token: str) -> bool:
    return fold(token) in STOPWORDS
