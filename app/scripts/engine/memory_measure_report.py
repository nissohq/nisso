"""The measurement kit's comparison table (nisse-acceptance.sh --measure): reads the raw files in <out> and prints
markdown. Standard library only; reads nothing outside <out>.

    memory_measure_report.py <out>
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

MB = 1024 * 1024


def load_env(out: Path) -> dict[str, str]:
    env: dict[str, str] = {}
    f = out / "measure-env.txt"
    if f.exists():
        for line in f.read_text().splitlines():
            if "=" in line:
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip()
    return env


def num(env: dict, k: str) -> float | None:
    try:
        return float(env[k]) if env.get(k) else None
    except ValueError:
        return None


def series(out: Path, name: str) -> dict[str, list[int]]:
    """{tag: [KiB, ...]} from an rss-<name>.txt ("<epoch ms> <tag> <KiB>" per line)."""
    f = out / f"rss-{name}.txt"
    res: dict[str, list[int]] = {}
    if f.exists():
        for line in f.read_text().splitlines():
            parts = line.split()
            if len(parts) == 3 and parts[2].isdigit():
                res.setdefault(parts[1], []).append(int(parts[2]))
    return res


def js(out: Path, name: str) -> dict | None:
    f = out / f"measure-{name}.json"
    try:
        return json.loads(f.read_text())
    except (OSError, ValueError):
        return None


def mb(kib: float | None) -> str:
    return "–" if kib is None else f"{kib / 1024:.0f} MB"


def mbytes(b: float | None) -> str:
    return "–" if b is None else f"{b / MB:.0f} MB"


def ms(v: float | None) -> str:
    return "–" if v is None else (f"{v / 1000:.1f} s" if v >= 1000 else f"{v:.0f} ms")


def lat(d: dict | None) -> str:
    return "–" if not d else f"{d['p50_ms']:.1f} / {d['p95_ms']:.1f} ms"


def mean(xs: list[int]) -> float | None:
    return sum(xs) / len(xs) if xs else None


def build(out: Path) -> str:
    env = load_env(out)
    core_dl, core_kb = num(env, "core_dl"), num(env, "core_disk_kb")
    off = series(out, "off").get("idle", [])
    off_idle = mean(off)
    serve_ms = num(env, "serve_ready_ms")
    rows = []
    rows.append(["off", mbytes(core_dl), mb(core_kb), mb(off_idle), "– (no memory work)", ms(serve_ms), "–", "–", "–", "no",
                 "baseline: serve + gateway, no memory provider"])
    for emb in ("none", "local"):
        m = js(out, f"nisso-{emb}")
        if not m:
            rows.append([f"nisso-{emb}"] + ["SKIPPED"] * 9 + ["not measured (see report: --memory-local for local)"])
            continue
        dl = (core_dl or 0) + ((num(env, "local_dl") or 0) if emb == "local" else 0)
        disk = (core_kb or 0) + ((num(env, "local_disk_kb") or 0) if emb == "local" else 0) + m.get("db_bytes", 0) / 1024
        r = m["rss_kb"]
        idle = None if off_idle is None else off_idle + r["overhead_idle_kb"]
        active = None if off_idle is None else off_idle + r["overhead_active_kb"]
        rec = m["recall_heldout"]["recall@5"]
        prov = m["recall_provider_path"]["recall@5"]
        rows.append([f"nisso-{emb}", mbytes(dl), mb(disk), mb(idle), mb(active),
                     f"{ms(serve_ms)} + {ms(m['ready_ms'])} provider", lat(m["save"]), lat(m["search"]),
                     f"{rec:.3f} (provider path {prov if prov is not None else '–'})", "no",
                     f"in-process: +{mb(r['overhead_idle_kb'])} idle, +{mb(r['overhead_active_kb'])} active; prefetch {lat(m['prefetch'])}"])
    h = js(out, "hindsight")
    hs = series(out, "hindsight")
    if h:
        dl = (core_dl or 0) + (num(env, "memory_dl") or 0)
        data_kb = num({"x": (out / "hindsight-data-kb.txt").read_text().strip()} if (out / "hindsight-data-kb.txt").exists() else {}, "x")
        disk = (core_kb or 0) + (num(env, "memory_disk_kb") or 0) + (data_kb or 0)
        hi, ha = mean(hs.get("idle", [])), max(hs.get("active", []) or [0]) or None
        pg = (out / "pg0-running-hindsight.txt").read_text().strip() if (out / "pg0-running-hindsight.txt").exists() else "?"
        rec = h["recall_heldout"]["recall@5"]
        rows.append(["hindsight", mbytes(dl), mb(disk),
                     mb(None if off_idle is None or hi is None else off_idle + hi),
                     mb(None if off_idle is None or ha is None else off_idle + ha),
                     f"{ms(num(env, 'hs_ready_ms'))} (Hindsight + pg0; serve {ms(serve_ms)} in parallel)",
                     lat(h["save"]), lat(h["search"]), "–" if rec is None else f"{rec:.3f}", pg,
                     f"chunks-mode retain (no LLM); Hindsight + pg0 alone: {mb(hi)} idle, {mb(ha)} active peak"])
    else:
        rows.append(["hindsight"] + ["SKIPPED"] * 9 + ["--memory not given, or Hindsight did not come up"])

    head = ["mode", "download", "disk", "idle RSS", "active RSS", "start → ready", "save p50/p95", "search p50/p95",
            "recall@5 held-out", "pg0", "notes"]
    lines = ["## Memory backends: measurements", "",
             f"Runs per latency: {env.get('runs', '?')}; idle window: {env.get('idle', '?')} s. RSS is summed over every "
             "engine process (serve + gateway; plus Hindsight and its postgres in Hindsight mode); Nisso memory lives "
             "inside the agent process, so its rows are the baseline plus the provider's measured in-process overhead. "
             "Held-out recall@5: the eval queries the calibration never saw (eval/run.py split).", "",
             "| " + " | ".join(head) + " |", "|" + "---|" * len(head)]
    lines += ["| " + " | ".join(str(c) for c in r) + " |" for r in rows]
    lines += ["", "### Not measured (SKIPPED)", ""]
    reason = "no LLM / API key: the kit runs with every proxy dead" if env.get("llm_key") != "yes" else "out of the kit's offline scope"
    lines += [f"- Nisso auto-retain (LLM extraction) quality and latency: SKIPPED ({reason}); R43 covers it with --chat-config.",
              f"- Nisso with the API embedder (OpenAI/OpenRouter): SKIPPED ({reason}).",
              f"- Hindsight fact extraction (retain with an LLM): SKIPPED ({reason}); measured in chunks mode instead."]
    lines += ["", "### RSS over time (KiB: min / mean / max, samples)", ""]
    for name in ("off", "hindsight"):
        for tag, xs in series(out, name).items():
            lines.append(f"- {name} {tag}: {min(xs)} / {mean(xs):.0f} / {max(xs)} ({len(xs)} samples, rss-{name}.txt)")
    for emb in ("none", "local"):
        m = js(out, f"nisso-{emb}")
        if m and m.get("rss_series"):
            by: dict[str, list[int]] = {}
            for _t, tag, kib in m["rss_series"]:
                by.setdefault(tag, []).append(kib)
            for tag, xs in by.items():
                lines.append(f"- nisso-{emb} provider process {tag}: {min(xs)} / {mean(xs):.0f} / {max(xs)} ({len(xs)} samples)")
    return "\n".join(lines) + "\n"


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print(__doc__, file=sys.stderr)
        return 2
    sys.stdout.write(build(Path(argv[1])))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
