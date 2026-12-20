// Dev-only scale test: pads the library with unrelated synthetic meeting chunks (distractors.mjs) and reports how noise
// false positives and meaning-only recall move with the library size, at the catalog's floors and margins.
//
//   node scripts/meaning-calibration/scale.mjs --model /path/to/bge-small-en-v1.5-q8_0.gguf [--sizes 0,1000,3000,10000] [--cache FILE]
//
// Sizes are distractor chunks added to the 183 of dataset.json; each size is a prefix of the next, so one embedding pass
// per chunk serves them all, and the vectors are cached on disk (default /tmp, outside the repo). Distractors are wrong for
// every query by construction, so anything of theirs a query returns costs precision and, with a margin, any that outscore
// a real answer cost recall. Only queries that reach meaning search are used (see lib.mjs).

import { parseArgs } from 'node:util'
import { DEFAULT_CACHE, SURFACES, catalogEmbedding, chunkMeeting, docText, evaluate, floorMargin, loadDataset, loadQueries, openEmbedder, pct, queryText, readQueries, scoreQueries } from './lib.mjs'
import { distractorMeeting } from './distractors.mjs'

const { values: args } = parseArgs({ options: { model: { type: 'string' }, cache: { type: 'string', default: DEFAULT_CACHE }, sizes: { type: 'string', default: '0,1000,3000,10000' } } })
const sizes = args.sizes.split(',').map(Number).sort((a, b) => a - b)
const meetings = loadDataset()
const reach = readQueries(loadQueries(), meetings).filter((q) => !q.skip)
const embedder = await openEmbedder(args.model, args.cache)

const real = []
for (const m of meetings) for (const c of chunkMeeting(m, 300)) real.push({ meetingId: m.id, v: await embedder.embed(docText(m.title, c.text)) })
for (const q of reach) q.v = await embedder.embed(queryText(q.text))

// distractor chunks, in a fixed order, until the largest size is reached
const pad = []
const t0 = Date.now()
for (let i = 0; pad.length < sizes.at(-1); i++) {
  const m = distractorMeeting(i)
  for (const c of chunkMeeting(m, 300)) {
    if (pad.length >= sizes.at(-1)) break
    pad.push({ meetingId: m.id, v: await embedder.embed(docText(m.title, c.text)) })
  }
  if (embedder.fresh() && i % 200 === 199) { embedder.save(); console.error(`  ${pad.length} distractor chunks (${embedder.fresh()} embedded, ${((Date.now() - t0) / 1000).toFixed(0)}s)`) }
}
embedder.save()
console.log(`${reach.length} queries reach meaning search; ${real.length} real chunks; ${pad.length} distractor chunks (${embedder.fresh()} newly embedded, ${((Date.now() - t0) / 1000).toFixed(0)}s)`)

console.log('\nCells: meaning-only P / R / F1; noise false positives; median best-chunk score of the noise queries; meaning queries returning nothing')
for (const s of SURFACES) {
  const cur = catalogEmbedding[s.key]
  console.log(`\n### ${s.name}: catalog floor ${cur.floor}, margin ${cur.margin}`)
  console.log('| distractor chunks | library chunks | meaning-only P | R | F1 | noise FP | noise best median | meaning empty |')
  console.log('|---|---|---|---|---|---|---|---|')
  for (const n of sizes) {
    const scored = scoreQueries(reach, [...real, ...pad.slice(0, n)])
    const e = evaluate(floorMargin(cur.floor, cur.margin), s.limit, scored)
    const noiseBest = pct(scored.filter((q) => q.type === 'noise').map((q) => q.best), 0.5)
    console.log(`| ${n} | ${real.length + n} | ${e.sem.p.toFixed(2)} | ${e.sem.r.toFixed(2)} | ${e.sem.f1.toFixed(2)} | ${Math.round(e.fp * e.noiseN)}/${e.noiseN} | ${noiseBest.toFixed(3)} | ${e.sem.empty.toFixed(2)} |`)
  }
}

// does a higher floor recover precision and noise at the largest size? (catalog margin kept)
const biggest = scoreQueries(reach, [...real, ...pad])
for (const s of SURFACES) {
  const cur = catalogEmbedding[s.key]
  console.log(`\n### ${s.name} at ${pad.length} distractor chunks: floor sweep, margin ${cur.margin}`)
  console.log('| floor | meaning-only P | R | F1 | noise FP | meaning empty |')
  console.log('|---|---|---|---|---|---|')
  for (let f = 0.62; f < 0.695; f += 0.01) {
    const floor = Math.round(f * 100) / 100
    const e = evaluate(floorMargin(floor, cur.margin), s.limit, biggest)
    console.log(`| ${floor.toFixed(2)}${floor === cur.floor ? ' (catalog)' : ''} | ${e.sem.p.toFixed(2)} | ${e.sem.r.toFixed(2)} | ${e.sem.f1.toFixed(2)} | ${Math.round(e.fp * e.noiseN)}/${e.noiseN} | ${e.sem.empty.toFixed(2)} |`)
  }
}
