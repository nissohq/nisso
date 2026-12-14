# nisso_memory eval

A small recall benchmark for the memory provider. **Synthetic data only: no real memory content.**

## The data

- `corpus.jsonl`: 117 memories of an invented small business, the "Réka Pékség" bakery in Szeged
  (its owner, staff, suppliers, customers, prices, recipes, lessons and recent events). Every
  person, company and number is made up. Hungarian with accents, Hungarian typed without accents,
  English, and mixed sentences. Dates are `days_ago` (0–58) relative to a pinned "now"
  (2026-12-10 12:00 Europe/Budapest). Tiers hot/warm/cold. Six rows supersede an older row
  (`supersedes_key`); the older row is retracted when the store is built.
- `queries.jsonl`: 40 answerable queries (24 Hungarian, 16 English) with the expected memory keys,
  and 20 nonsense queries with no answer. Kinds: `paraphrase`, `inflected`, `accentless`, `date`
  (with a `date` filter such as `yesterday` or `last 7 days`), `cross_lang`, `keyword`, `nonsense`.

The corpus and the queries were written by hand for this eval (by the implementing agent, from an
invented scenario). Do not edit the corpus to make a metric pass: a corpus edit changes its hash
and forces a recalibration (`test_calibration.py`).

## Metrics

- `recall@5`, `mrr`: of `memory_search` (hybrid, date filter applied), top 5.
- `inject_precision`: injected hits that are expected, over all injected hits (answerable queries).
- `inject_recall`: the share of expected memories the auto-recall gate injects.
- `nonsense_false_rate`: nonsense queries where anything was injected. Must be 0.

## Running

From `app/engine/plugins`:

```
uv run --python 3.14 --with numpy python -m nisso_memory.eval.run --embedder none
NISSO_MEMORY_LOCAL_DIR=<memory-local dir> uv run --python 3.14 --with numpy --with onnxruntime \
  --with tokenizers python -m nisso_memory.eval.run --embedder local
OPENAI_API_KEY=… uv run --python 3.14 --with numpy python -m nisso_memory.eval.run --embedder api
```

`none` runs in CI (`tests/test_eval_none.py`). `local` needs the memory-local pack (or the
e5-small int8 model and tokenizer in `<dir>/model/`), `api` needs a key; both are manual.

## Calibration

`python -m nisso_memory.eval.calibrate --embedder none|local|api` grid-searches the vector floor
margin, the small-corpus floor, the vector RRF weight, the lexical floor and whether the
both-branches path may inject, and writes the entry for that embedder identity into
`../calibration.json` with the corpus hash and the date. An identity without an entry (for example
the `api` embedders until someone runs this with a key) uses Marveen's floor and a lexical-only
auto-inject gate.

The grid is tuned on about two thirds of the queries and reported on the held-out rest (`run.split`).
Answerable queries are grouped by their expected notes (a hu/en pair asking for the same note is one
group), and every third group is held out, so no held-out query shares an expected note with a tune
query; nonsense queries are split by index. In `calibration.json`, `measured.tune` is in-sample,
`measured.held_out` is out-of-sample, and `measured.all` covers the whole set (mostly in-sample). The
held-out part is small (21 queries, 14 answerable; no `accentless` query lands in it), so its numbers are noisy.

Results with this split (2026-12-11):

| identity | part | recall@5 | MRR | inject precision | inject recall | nonsense false rate |
|---|---|---|---|---|---|---|
| none | tune (in-sample) | 0.673 | 0.606 | 1.0 | 0.096 | 0 |
| none | held-out | 0.679 | 0.625 | 1.0 | 0.071 | 0 |
| local e5-small int8 | tune (in-sample) | 0.712 | 0.731 | 1.0 | 0.250 | 0 |
| local e5-small int8 | held-out | 0.679 | 0.714 | 1.0 | 0.214 | 0 |

For `none`, every lexical floor from 0.20 to 0.55 gives the same result on this corpus, so the
tie-break picks the most conservative one (0.55). For `local`, the margin is 0.12 with this split
(0.14 with the earlier index split).
