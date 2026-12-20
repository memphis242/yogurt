# Meaning-search calibration (dev only)

Measures which meetings "search by meaning" should return, with the real embedding model (BGE small en v1.5, q8_0, 384
dims), on a synthetic English meeting library with labeled queries. It exists to choose the catalog's
`embedding.palette` and `embedding.page` floors and margins (and to check chunk sizes against the model's 512-token context), instead of guessing.

**Dev only, not shipped.** `electron-builder.yml` packs `files: out/**` and `package.json`, plus named `extraResources`
(`resources/bin`, word lists) and nothing from `scripts/`, so none of this is in the app. Nothing in `src/` imports it.

## Files

- `build-dataset.mjs` - builds `dataset.json` and `queries.json` (deterministic) from `meetings-a.mjs` and `meetings-b.mjs`
  (hand-written topical turns; small talk and tangents are interleaved up to a target length) and the query list inside it.
- `dataset.json` - 49 meetings (2 untitled, 3 near-empty), 122 transcript chunks, 16 notes chunks, 45 summary chunks.
- `queries.json` - 100 queries: 34 paraphrase, 15 topic, 17 exact term, 12 person name, 22 noise.
- `calibrate.mjs` - chunks like the app (`chunks.ts`, `CHUNK_WORDS = 300`), builds prompts like `vectors.ts` from
  `catalog/catalog.json` `embedding`, embeds with node-llama-cpp, and evaluates selection rules.

Labels: paraphrase and topic queries have hand-written relevant meeting ids, plus `maybe` ids that are arguable (counted as
neither right nor wrong). Exact-term and name queries are labeled by a literal match over the meeting text, speakers
included, so they are keyword truth (meaning search is not expected to be good at them; hybrid search covers them).
Noise queries have no relevant meeting: backchannel and single generic words ("okay", "thanks", "meeting") and off-topic
questions ("weather in paris").

## Rerun

From `app/` (pnpm deps installed):

```
node scripts/meaning-calibration/calibrate.mjs --model /path/to/bge-small-en-v1.5-q8_0.gguf
```

Options: `--cache FILE` (default `/tmp/yogurt-meaning-calibration-cache.json`; embeddings, keyed by text hash and model, so
a rerun after changing only the rules takes under a second), `--top 200`, `--noise-max 0.1` (noise false-positive limit
used to pick the "best" rules). To change the data, edit the `meetings-*.mjs` files or the query list in `build-dataset.mjs`
and run `node scripts/meaning-calibration/build-dataset.mjs`. It runs in about 4 s on CPU.

Download and verify the model (url and sha256 are from `catalog/catalog.json`, `embedding`):

```
curl -L -o bge-small-en-v1.5-q8_0.gguf "https://huggingface.co/CompendiumLabs/bge-small-en-v1.5-gguf/resolve/d32f8c040ea3b516330eeb75b72bcc2d3a780ab7/bge-small-en-v1.5-q8_0.gguf"
echo "ec38e8da142596baa913124ae50550de284b6916bf59577ef2f0cb9660c2f514  bge-small-en-v1.5-q8_0.gguf" | sha256sum -c
```

The script keeps the app's `maxChars` cut (2400) and clips to 504 tokens only to avoid a context error (it reports how many).

## Metrics

Per query: precision = right / returned, recall = right / min(relevant, limit), F1; macro-averaged over relevant queries
(an empty answer scores 0). "Meaning-only" averages over paraphrase and topic queries only, the ones keyword search cannot
find. Noise FP = fraction of noise queries that return any meeting. Surfaces: Cmd-K (8 meetings) and the search page (50).

## Results (BGE small q8_0, 49 meetings, 183 chunks, 100 queries)

Scores are cosine of unit vectors. Best-chunk distributions:

| group | n | min | p25 | median | p75 | max |
|---|---|---|---|---|---|---|
| noise queries | 22 | 0.462 | 0.570 | 0.606 | 0.621 | 0.670 |
| paraphrase | 34 | 0.596 | 0.642 | 0.663 | 0.677 | 0.735 |
| topic | 15 | 0.657 | 0.684 | 0.714 | 0.741 | 0.818 |
| exact term | 17 | 0.539 | 0.578 | 0.604 | 0.622 | 0.736 |
| person name | 12 | 0.491 | 0.553 | 0.592 | 0.636 | 0.639 |

BGE's scores are compressed: generic or off-topic queries ("sorry" 0.670, "sounds good" 0.653, "meeting" 0.649, "okay"
0.642, "yoga class schedule" 0.621, "bitcoin price today" 0.610) land where paraphrases of real topics do. No floor
separates them cleanly; the best chunk score is still the best separator (AUC 0.92 for meaning vs noise queries, against
0.88 for best minus median, 0.77 for z-score, 0.70-0.80 for best minus the mean of the top 5/10/25 chunks). So relative
signals (spread margin, breadth, gap, z-score) do not replace a floor. Rank caps changed nothing measurable.

Findings that drive the recommendation:

1. The current floor 0.58 lets 59% of noise queries through (73% of stopword-only ones such as "okay").
2. Backchannel queries match every meeting's small talk. Skipping queries made only of stopwords/backchannel removes
   half the noise set with no recall cost, which lets the floor drop to about 0.62-0.64 instead of 0.65+.
3. A fixed margin of 0.06 behind the best chunk raises precision (about +0.07 meaning-only) for a small recall cost; 0.10
   costs no recall in the 0.62-0.64 floor range and still trims the weak tail.
4. Exact terms and names are weak for meaning search at any floor (recall 0.08 and 0.00 at 0.64), so keyword search must
   stay in the hybrid; do not judge meaning search on them.

| surface | rule | meaning-only P / R / F1 | all-queries P / R / F1 | noise FP |
|---|---|---|---|---|
| Cmd-K | current: floor 0.58, margin 0.06 | 0.574 / 0.901 / 0.610 | 0.535 / 0.703 / 0.517 | 59% |
| Cmd-K | recommended: floor 0.64, margin 0.06, skip stopword-only queries | 0.692 / 0.656 / 0.633 | 0.460 / 0.429 / 0.417 | 5% |
| Cmd-K | strict: floor 0.65, same | 0.626 / 0.588 / 0.571 | 0.419 / 0.387 / 0.378 | 0% |
| Search page | current: floor 0.58, margin 0.06 | 0.565 / 0.908 / 0.597 | 0.529 / 0.707 / 0.507 | 59% |
| Search page | recommended: floor 0.62, margin 0.10, skip stopword-only queries | 0.546 / 0.799 / 0.581 | 0.449 / 0.579 / 0.441 | 9% |
| Search page | floor 0.62, no margin, skip stopword-only | 0.505 / 0.799 / 0.548 | 0.423 / 0.579 / 0.421 | 9% |

Chunk size: with the title line, the longest 300-word chunk is 479 tokens (p95 461, p99 479), under the 504 limit, so none
clip. Smaller `CHUNK_WORDS` is not needed for the model's context.

Caveats: the library is small (183 chunks), so "best irrelevant chunk" scores are lower than they will be in a library of
thousands of chunks; recheck the floor on real data. Backchannel noise is half of the noise set; the stopword gate's
benefit scales with how often real users type such queries.

## In the app

`catalog/catalog.json` `embedding.palette` is `{ floor: 0.64, margin: 0.06 }` and `embedding.page` is
`{ floor: 0.62, margin: 0.1 }`, the recommended rules above. The small-talk gate is `SMALL_TALK` in
`src/main/library/meaning.ts`, the same word list as `STOP` in `calibrate.mjs`: keep the two in step. After changing the
model, its prompts or the chunking, rerun this and update the catalog.
