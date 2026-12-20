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
- `lib.mjs` - what the three scripts below share: chunking and prompts as the app does them, the model with its disk
  cache, how a query reaches meaning search (next section), and the selection rule and metrics.
- `calibrate.mjs` - chunks like the app (`chunks.ts`, `CHUNK_WORDS = 300`), builds prompts like `vectors.ts` from
  `catalog/catalog.json` `embedding`, embeds with node-llama-cpp, and evaluates many selection rules.
- `heldout.mjs` - splits the queries in two halves, tunes floor and margin on one and scores the other.
- `scale.mjs` and `distractors.mjs` - pad the library with thousands of unrelated synthetic chunks and measure the catalog
  floors again.

Labels: paraphrase and topic queries have hand-written relevant meeting ids, plus `maybe` ids that are arguable (counted as
neither right nor wrong). Exact-term and name queries are labeled by a literal match over the meeting text, speakers
included, so they are keyword truth (meaning search is not expected to be good at them; hybrid search covers them).
Noise queries have no relevant meeting: backchannel and single generic words ("okay", "thanks", "meeting") and off-topic
questions ("weather in paris").

## What reaches meaning search

The app does not embed what the person typed. `store.parseSearch` takes out the people and dates the query names, and
`plan` / `meaningful` (`searchIpc.ts`) search by meaning only what is left, if it is 3+ characters; `smallTalk`
(`library/smallTalk.ts`, the one word list, imported by `lib.mjs` and the app) then skips acknowledgements and filler.
`lib.mjs` does the same to every labeled query before embedding it: dates are taken out by the app's own
`parseSearchQuery` (`src/shared/searchQuery.ts`, which Node runs directly), people by matching the first names of the
library's speakers and of the name queries (the app's matcher uses the user's own people index). A query with nothing
left, or only small talk, never reaches meaning search, so it is not scored there. In `queries.json` that is all 12 name
queries ("Priya" is a person, so nothing is left to embed), `um` (2 characters) and 10 small-talk noise queries, so 77 of
the 100 queries are evaluated. Names are still a keyword search job. One real effect: "bitcoin price today" is embedded as
"bitcoin price" (the date word is not part of the text), and that now clears the Cmd-K floor.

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

## Rerun the other scripts

```
node scripts/meaning-calibration/heldout.mjs --model /path/to/bge-small-en-v1.5-q8_0.gguf
node scripts/meaning-calibration/scale.mjs --model /path/to/bge-small-en-v1.5-q8_0.gguf [--sizes 0,1000,3000,10000]
```

Both share the embedding cache (`--cache`, default `/tmp/yogurt-meaning-calibration-cache.json`, about 20 MB at 10k
distractors, outside the repo). The first `scale.mjs` run embeds 10k chunks in about 3 minutes on CPU; later runs take seconds.

## Results (BGE small q8_0, 49 meetings, 183 chunks, 77 queries that reach meaning search)

Scores are cosine of unit vectors. Best-chunk distributions (calibrate.mjs, queries as the app embeds them):

| group | n | min | p25 | median | p75 | max |
|---|---|---|---|---|---|---|
| noise queries | 21 | 0.462 | 0.570 | 0.593 | 0.621 | 0.670 |
| paraphrase | 34 | 0.596 | 0.642 | 0.663 | 0.677 | 0.735 |
| topic | 15 | 0.657 | 0.684 | 0.714 | 0.741 | 0.818 |
| exact term | 17 | 0.539 | 0.578 | 0.604 | 0.622 | 0.736 |

(The noise row still includes the small-talk queries, which the gate removes before searching; calibrate.mjs keeps them
so the rules with and without the gate can be compared. `um` is dropped as too short.) BGE's scores are compressed: generic or
off-topic queries ("sorry" 0.670, "sounds good" 0.653, "bitcoin price today" 0.652, "meeting" 0.649, "okay" 0.642, "yoga
class schedule" 0.621) land where paraphrases of real topics do. No floor separates them cleanly; the best chunk score is
still the best separator (AUC 0.91 for meaning vs noise queries, against 0.87 for best minus median, 0.77 for z-score,
0.69-0.80 for best minus the mean of the top 5/10/25 chunks), so relative signals do not replace a floor.

Findings that drive the catalog values:

1. A floor of 0.58 lets over half of the noise queries through (70% of the small-talk ones such as "okay").
2. Small-talk queries match every meeting's small talk. Skipping them removes about half of the noise set at no recall
   cost, which lets the floor drop to 0.62-0.64 instead of 0.65+.
3. A fixed margin of 0.06 behind the best chunk raises precision (about +0.07 meaning-only) for a small recall cost; 0.10
   costs no recall in the 0.62-0.64 floor range and still trims the weak tail.
4. Exact terms and names are weak for meaning search at any floor (exact recall 0.08 at 0.64), so keyword search must
   stay in the hybrid; do not judge meaning search on them.

All 183-chunk numbers, with the small-talk gate (calibrate.mjs, "Current vs recommended"):

| surface | rule | meaning-only P / R / F1 | all-queries P / R / F1 | noise FP (21 incl. small talk) |
|---|---|---|---|---|
| Cmd-K | previous: floor 0.58, margin 0.06, no gate | 0.574 / 0.901 / 0.610 | 0.541 / 0.795 / 0.565 | 57% |
| Cmd-K | catalog: floor 0.64, margin 0.06, gate | 0.692 / 0.656 / 0.633 | 0.544 / 0.508 / 0.493 | 10% |
| Cmd-K | floor 0.65, same | 0.626 / 0.588 / 0.571 | 0.495 / 0.457 / 0.446 | 5% |
| Search page | catalog: floor 0.62, margin 0.10, gate | 0.546 / 0.799 / 0.581 | 0.463 / 0.659 / 0.483 | 14% |
| Search page | floor 0.62, no margin, gate | 0.505 / 0.799 / 0.548 | 0.433 / 0.659 / 0.459 | 14% |

Chunk size: with the title line, the longest 300-word chunk is 479 tokens (p95 461, p99 479), under the 504 limit, so none
clip. Smaller `CHUNK_WORDS` is not needed for the model's context.

## Held-out check (heldout.mjs)

The 77 queries are split by the SHA-1 of their text, alternately within each type: half A has 40 (exact 9, noise 6,
paraphrase 17, topic 8), half B 37 (exact 8, noise 5, paraphrase 17, topic 7). Floor 0.55-0.75 and margin none/0.02-0.15 are
tuned on one half (best meaning-only F1, noise FP <= 10%, ties to the higher floor) and scored on the other, both ways.
Cells: meaning-only P / R / F1; noise false positives among the queries that reach search.

| surface | tuned on -> scored on | rule | tuning half | held-out half |
|---|---|---|---|---|
| Cmd-K | A -> B | catalog 0.64 / 0.06 | 0.68 / 0.67 / 0.64; 2/6 | 0.70 / 0.65 / 0.63; 0/5 |
| Cmd-K | A -> B | tuned 0.66 / 0.08 | 0.55 / 0.50 / 0.51; 0/6 | 0.65 / 0.55 / 0.57; 0/5 |
| Cmd-K | B -> A | catalog 0.64 / 0.06 | 0.70 / 0.65 / 0.63; 0/5 | 0.68 / 0.67 / 0.64; 2/6 |
| Cmd-K | B -> A | tuned 0.60 / 0.04 | 0.69 / 0.85 / 0.70; 0/5 | 0.75 / 0.85 / 0.72; 3/6 |
| Search page | A -> B | catalog 0.62 / 0.10 | 0.57 / 0.87 / 0.62; 3/6 | 0.52 / 0.72 / 0.54; 0/5 |
| Search page | A -> B | tuned 0.66 / 0.08 | 0.55 / 0.50 / 0.51; 0/6 | 0.65 / 0.55 / 0.57; 0/5 |
| Search page | B -> A | catalog 0.62 / 0.10 | 0.52 / 0.72 / 0.54; 0/5 | 0.57 / 0.87 / 0.62; 3/6 |
| Search page | B -> A | tuned 0.60 / 0.04 | 0.69 / 0.85 / 0.70; 0/5 | 0.74 / 0.85 / 0.71; 3/6 |

Held-out averages: Cmd-K catalog F1 0.63 (noise FP 17%) vs tuned 0.64 (25%); page catalog 0.58 (25%) vs tuned 0.64 (25%).
The tuned values do not agree between halves (0.66 / 0.08 against 0.60 / 0.04) and each half has only 5-6 noise queries, so a
single noise query moves the false-positive rate by 17-20 points: what a half picks is mostly which noise queries it
holds. The catalog values lose little from tuning half to held-out half (F1 0.64 -> 0.63 on Cmd-K), which is what a
rule that does not depend on the half should do. Details in `heldout.mjs` output.

## Scale (scale.mjs)

The 183 real chunks plus 0 / 1k / 3k / 10k chunks of synthetic meetings from 26 unrelated domains (clinics, a mill, a
parish committee; no server, hiring, pricing, security, finance, weather, food, sports or science talk), chunked at 300 words
like the app, at the catalog floors and margins. "Noise best median" is the median best-chunk score of the noise queries that
reach search; distractors never raise it, so a floor sees the same noise either way, but more chunks compete for the
top places of real queries.

| surface | distractor chunks | meaning-only P / R / F1 | noise FP (11 queries) | meaning queries returning nothing |
|---|---|---|---|---|
| Cmd-K 0.64 / 0.06 | 0 | 0.69 / 0.66 / 0.63 | 2 | 16% |
| Cmd-K | 1000 | 0.66 / 0.65 / 0.60 | 2 | 12% |
| Cmd-K | 3000 | 0.63 / 0.63 / 0.58 | 2 | 12% |
| Cmd-K | 10000 | 0.59 / 0.62 / 0.55 | 4 | 10% |
| Page 0.62 / 0.10 | 0 | 0.55 / 0.80 / 0.58 | 3 | 6% |
| Page | 1000 | 0.47 / 0.80 / 0.51 | 3 | 4% |
| Page | 3000 | 0.43 / 0.80 / 0.47 | 3 | 2% |
| Page | 10000 | 0.34 / 0.79 / 0.37 | 4 | 2% |

Recall holds (Cmd-K 0.66 -> 0.62, page 0.80 -> 0.79) and noise rises from 2-3 to 4 of 11 at 10k. Precision falls with size,
slowly on Cmd-K and faster on the page (0.55 -> 0.34), because the page lists up to 50 meetings and more unrelated chunks
clear 0.62. Some of that is not real error: a distractor about a PTA complaint or a clerk's filings is a defensible hit for
"customer complaint" or "legal risks in a contract", but the labels call it wrong, so treat precision here as a lower
bound. At 10k, raising the page floor to 0.64 (margin 0.10) gives P 0.53 / R 0.66 / F1 0.51 against 0.34 / 0.79 / 0.37 at
0.62, and 0.63 gives 0.44 / 0.74 / 0.47; the Cmd-K floor 0.64 is already at the best F1 of its sweep (0.65: 0.53, 0.63: 0.54).

## Recommendation

Keep `palette` {0.64, 0.06} and `page` {0.62, 0.10}. The held-out halves do not agree on a better rule (the noise set is too
small to tune on), and the catalog values hold up on the half they were not tuned on. The scale run does not show the floors
failing: Cmd-K recall and noise barely move up to 10k chunks. The one clear trend is the page's precision falling with
library size at 0.62; a page floor of 0.63-0.64 would hold it at a cost of 0.05-0.13 recall on small libraries. The evidence
is synthetic and the labels count related distractors as wrong, so this is not enough to change it; it is the first thing to
revisit with real libraries (a person with 3k+ chunks who finds the search page too loose). After changing the model, its
prompts or the chunking, rerun all three scripts and update the catalog.

Caveats: the library is small and synthetic, only 11-12 noise queries reach meaning search, and the model is English-only.

## In the app

`catalog/catalog.json` `embedding.palette` is `{ floor: 0.64, margin: 0.06 }` and `embedding.page` is
`{ floor: 0.62, margin: 0.1 }`. The small-talk gate is `smallTalk` in `src/main/library/smallTalk.ts`, imported by
`lib.mjs`, so the app and the calibration cannot drift apart.
