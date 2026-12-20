// Dev-only held-out check of the catalog's meaning-search floors and margins.
//
//   node scripts/meaning-calibration/heldout.mjs --model /path/to/bge-small-en-v1.5-q8_0.gguf [--cache FILE] [--noise-max 0.1]
//
// The queries that reach meaning search (what is left after people and dates are taken out must be 3+ characters and not
// small talk; see lib.mjs) are split in two halves, deterministically and stratified by type: within each type they are
// ordered by the SHA-1 of their text and dealt alternately to halves A and B. Floor and margin are tuned on one half
// (best meaning-only F1 with noise false positives <= --noise-max; ties go to the higher floor, then the smaller margin)
// and scored on the other, in both directions, for each surface. The catalog's own values are scored on the same halves.

import { parseArgs } from 'node:util'
import { createHash } from 'node:crypto'
import { DEFAULT_CACHE, SURFACES, catalogEmbedding, chunkMeeting, docText, evaluate, floorMargin, loadDataset, loadQueries, openEmbedder, queryText, readQueries, scoreQueries } from './lib.mjs'

const { values: args } = parseArgs({ options: { model: { type: 'string' }, cache: { type: 'string', default: DEFAULT_CACHE }, 'noise-max': { type: 'string', default: '0.1' } } })
const NOISE_MAX = Number(args['noise-max'])
const meetings = loadDataset()
const read = readQueries(loadQueries(), meetings)
const reach = read.filter((q) => !q.skip)
const skipped = read.filter((q) => q.skip)
console.log(`${reach.length} of ${read.length} queries reach meaning search; skipped ${skipped.length}: ${skipped.map((q) => `${q.query} (${q.skip})`).join(', ')}`)

const embedder = await openEmbedder(args.model, args.cache)
const chunks = []
for (const m of meetings) for (const c of chunkMeeting(m, 300)) chunks.push({ meetingId: m.id, v: await embedder.embed(docText(m.title, c.text)) })
for (const q of reach) q.v = await embedder.embed(queryText(q.text))
embedder.save()
const scored = scoreQueries(reach, chunks)

// split
const sha = (s) => createHash('sha1').update(s).digest('hex')
const halves = { A: [], B: [] }
for (const type of [...new Set(scored.map((q) => q.type))].sort()) {
  scored.filter((q) => q.type === type).sort((a, b) => sha(a.query).localeCompare(sha(b.query))).forEach((q, i) => halves[i % 2 ? 'B' : 'A'].push(q))
}
const countsOf = (qs) => Object.entries(Object.groupBy(qs, (q) => q.type)).map(([t, v]) => `${t} ${v.length}`).join(', ')
for (const h of ['A', 'B']) console.log(`half ${h}: ${halves[h].length} queries (${countsOf(halves[h])})`)

// grid
const floors = Array.from({ length: 21 }, (_, i) => Math.round((0.55 + i * 0.01) * 100) / 100)
const margins = [undefined, ...Array.from({ length: 14 }, (_, i) => Math.round((0.02 + i * 0.01) * 100) / 100)]
const ruleOf = (floor, margin) => margin === undefined ? { floor } : floorMargin(floor, margin)
/** lexicographic: the first key part that differs decides, larger wins */
const better = (a, b) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i]; return false }
function tune(qs, limit) {
  let best
  for (const floor of floors) for (const margin of margins) {
    const e = evaluate(ruleOf(floor, margin), limit, qs)
    const ok = e.fp <= NOISE_MAX
    const key = [ok ? 1 : 0, ok ? e.sem.f1 : -e.fp, floor, -(margin ?? 1)]
    if (!best || better(key, best.key)) best = { floor, margin, e, key }
  }
  return best
}
const pct = (x) => `${(100 * x).toFixed(0)}%`
const f3 = (x) => x.toFixed(2)
const cell = (e) => `${f3(e.sem.p)} / ${f3(e.sem.r)} / ${f3(e.sem.f1)}; ${f3(e.p)} / ${f3(e.r)} / ${f3(e.f1)}; ${Math.round(e.fp * e.noiseN)}/${e.noiseN}`
const name = (floor, margin) => `floor ${f3(floor)}, margin ${margin === undefined ? 'none' : f3(margin)}`

console.log(`\nCells: meaning-only P / R / F1; all-types P / R / F1; noise false positives (reaching noise queries)`)
const summary = {}
for (const s of SURFACES) {
  const cur = catalogEmbedding[s.key]
  console.log(`\n### ${s.name}: catalog ${name(cur.floor, cur.margin)}`)
  console.log('| tuned on | rule | on tuning half | on held-out half |')
  console.log('|---|---|---|---|')
  const rows = []
  for (const [tuneOn, testOn] of [['A', 'B'], ['B', 'A']]) {
    const t = tune(halves[tuneOn], s.limit)
    const entries = [['catalog', cur.floor, cur.margin], ['tuned', t.floor, t.margin]]
    for (const [label, floor, margin] of entries) {
      const rule = ruleOf(floor, margin)
      const train = evaluate(rule, s.limit, halves[tuneOn]), test = evaluate(rule, s.limit, halves[testOn])
      rows.push({ label, test })
      console.log(`| ${tuneOn} -> ${testOn} | ${label}: ${name(floor, margin)} | ${cell(train)} | ${cell(test)} |`)
    }
  }
  const avg = (label, f) => { const r = rows.filter((x) => x.label === label).map((x) => f(x.test)); return r.reduce((a, b) => a + b, 0) / r.length }
  for (const label of ['catalog', 'tuned']) console.log(`held-out average, ${label}: meaning-only P ${f3(avg(label, (e) => e.sem.p))} R ${f3(avg(label, (e) => e.sem.r))} F1 ${f3(avg(label, (e) => e.sem.f1))}; noise FP ${pct(avg(label, (e) => e.fp))}`)
}
