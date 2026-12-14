"""Repo hygiene for the nisso_memory package: no home-dir paths, Marveen headers, licence file."""

from __future__ import annotations

from pathlib import Path

PKG = Path(__file__).resolve().parents[1] / "plugins" / "nisso_memory"

HEADER = (
    "# Ported from Marveen (https://github.com/Szotasz/marveen), MIT License,\n"
    "# Copyright (c) 2026 Szotasz. See LICENSE-MARVEEN. Changes: "
)

# Files ported from Marveen; each must start with HEADER. Tasks append to this list.
PORTED: list[str] = ["store.py", "dates.py", "stopwords.py", "search.py", "guards.py", "supersede.py", "prompts.py"]

FORBIDDEN = ("Path.home(", "expanduser(", '"~/', "'~/", 'os.environ["HOME"]', "os.environ['HOME']",
             'os.getenv("HOME")', "os.getenv('HOME')", 'environ.get("HOME")', "environ.get('HOME')")


def test_no_home_paths():
    offenders = []
    for py in PKG.rglob("*.py"):
        text = py.read_text(encoding="utf-8")
        for needle in FORBIDDEN:
            if needle in text:
                offenders.append(f"{py.relative_to(PKG)}: {needle}")
    assert offenders == []


def test_ported_files_have_header():
    for name in PORTED:
        text = (PKG / name).read_text(encoding="utf-8")
        assert text.startswith(HEADER), name
        first_two = text.splitlines()[1]
        assert len(first_two) > len(HEADER.splitlines()[1]) + 2, f"{name}: header lacks a Changes line"


def test_license_file_present():
    text = (PKG / "LICENSE-MARVEEN").read_text(encoding="utf-8")
    assert text.startswith("MIT License")
    assert "Copyright (c) 2026 Szotasz" in text
    assert "THE SOFTWARE IS PROVIDED \"AS IS\"" in text
