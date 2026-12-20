// Dev-only calibration of "search by meaning": embeds a synthetic meeting library and labeled queries with the real
// embedding model, then compares selection rules (which meetings a query returns) at two surfaces.
//
//   node scripts/meaning-calibration/calibrate.mjs --model /path/to/bge-small-en-v1.5-q8_0.gguf [--cache FILE] [--top 200] [--noise-max 0.1]
//
// Run from app/. See README.md. Nothing here is imported by the app. The chunking, prompts, model cache, query reading
// and selection it shares with heldout.mjs and scale.mjs live in lib.mjs (copies of the app's code, named there).

import { parseArgs } from 'node:util'
import { DEFAULT_CACHE, LIMIT_TOKENS, SEMANTIC, catalogEmbedding, chunkMeeting, docText, dot, evaluate, fmt, loadDataset, loadQueries, mean, openEmbedder, pct, queryText, readQueries, scoreQueries, select, smallTalk } from './lib.mjs'

const { values: args } = parseArgs({
  options: {
    model: { type: 'string' },
    cache: { type: 'string', default: DEFAULT_CACHE },
    top: { type: 'string', default: '200' },
    'noise-max': { type: 'string', default: '0.1' },
  },
})
const TOP = Number(args.top)
const NOISE_MAX = Number(args['noise-max'])
const FORMAT = { maxChars: catalogEmbedding.maxChars }
const meetings = loadDataset()
// the text the app embeds for each query (people and dates taken out); a query with nothing (under 3 characters) left
// never reaches meaning search. Small talk stays here: the rules below compare with and without the small-talk gate.
const allQueries = readQueries(loadQueries(), meetings)
const unreached = allQueries.filter((q) => q.skip === 'short')
let queries = allQueries.filter((q) => q.skip !== 'short')
const embedder = await openEmbedder(args.model, args.cache)
const tokens = embedder.tokens
if (unreached.length) console.log(`${unreached.length} queries never reach meaning search (nothing but people or dates left): ${unreached.map((q) => `${q.query} [${q.type}]`).join(', ')}`)

// ---- library ------------------------------------------------------------------------------------------------
const chunks = []
for (const m of meetings) for (const c of chunkMeeting(m, 300)) chunks.push({ meetingId: m.id, kind: c.kind, doc: docText(m.title, c.text) })
console.log(`library: ${meetings.length} meetings, ${chunks.length} chunks (${chunks.filter((c) => c.kind === 'transcript').length} transcript, ${chunks.filter((c) => c.kind === 'mine').length} notes, ${chunks.filter((c) => c.kind === 'summary').length} summary), ${queries.length} queries`)
const byType = {}
for (const q of queries) byType[q.type] = (byType[q.type] ?? 0) + 1
console.log('queries by type:', JSON.stringify(byType))
const perMeeting = {}
for (const c of chunks) if (c.kind === 'transcript') perMeeting[c.meetingId] = (perMeeting[c.meetingId] ?? 0) + 1
const hist = {}
for (const n of Object.values(perMeeting)) hist[n] = (hist[n] ?? 0) + 1
console.log('transcript chunks per meeting:', JSON.stringify(hist))


// ---- token counts (does a chunk fit the context?) -----------------------------------------------------------
function tokenReport(CHUNK_WORDS) {
  const t = []
  for (const m of meetings) for (const c of chunkMeeting(m, CHUNK_WORDS)) t.push(tokens(docText(m.title, c.text)))
  return { n: t.length, max: Math.max(...t), p95: pct(t, 0.95), p99: pct(t, 0.99), over: t.filter((x) => x > LIMIT_TOKENS).length / t.length }
}
console.log(`\n== Tokens per embedded document (title line + chunk, after the ${FORMAT.maxChars}-char cut; limit ${LIMIT_TOKENS} = 512 context - 8 spare) ==`)
console.log('CHUNK_WORDS  chunks   max   p95   p99   over-limit')
let fits
for (const w of [300, 250, 220, 200, 180, 150, 120, 100]) {
  const r = tokenReport(w)
  if (r.p99 <= LIMIT_TOKENS && fits === undefined) fits = w
  console.log(`${String(w).padStart(11)}  ${String(r.n).padStart(6)}  ${String(r.max).padStart(4)}  ${String(r.p95).padStart(4)}  ${String(r.p99).padStart(4)}   ${(100 * r.over).toFixed(1)}%`)
}
console.log(`largest CHUNK_WORDS in that list with p99 <= ${LIMIT_TOKENS}: ${fits ?? 'none'}`)

// ---- embeddings ---------------------------------------------------------------------------------------------
const t0 = Date.now()
for (const c of chunks) c.v = await embedder.embed(c.doc)
for (const q of queries) q.v = await embedder.embed(queryText(q.text))
embedder.save()
console.log(`\nembedded ${chunks.length + queries.length} texts (${embedder.fresh()} new, ${embedder.clipped()} clipped to ${LIMIT_TOKENS} tokens) in ${((Date.now() - t0) / 1000).toFixed(1)}s; cache ${embedder.cachePath}`)

// ---- scoring -------------------------------------------------------------------------------------------------
queries = scoreQueries(queries, chunks, TOP)
for (const q of queries) {
  const top = (n) => mean(q.scored.slice(0, n).map((x) => x.s))
  q.features = {
    best: q.best,
    'best - median': q.best - q.median,
    'z-score of best': (q.best - q.mean) / q.sd,
    'best - mean(top5 chunks)': q.best - top(5),
    'best - mean(top10 chunks)': q.best - top(10),
    'best - mean(top25 chunks)': q.best - top(25),
  }
}
if (chunks.length < TOP) console.log(`note: the library has ${chunks.length} chunks, fewer than the ${TOP} scored per query, so "median of the top ${TOP}" is the median of all chunks here; a bigger library has a higher one`)

// ---- rules ---------------------------------------------------------------------------------------------------
// The small-talk gate is smallTalk() of src/main/library/smallTalk.ts, run on the text left of the query.
const stopOnly = (q) => smallTalk(q.text)
const evalRule = (rule, limit) => evaluate(rule, limit, queries)

const floors = Array.from({ length: 21 }, (_, i) => Math.round((0.55 + i * 0.01) * 100) / 100)
const rules = [{ name: 'current floor 0.58 + margin 0.06', family: 'a', floor: 0.58, bar: (q) => q.best - 0.06, params: 'floor=0.58 margin=0.06' }]
for (const f of floors) rules.push({ name: `floor ${f.toFixed(2)}`, family: 'b', floor: f, params: `floor=${f.toFixed(2)}` })
for (const f of floors) for (const n of [3, 5, 8, 10, 15]) rules.push({ name: `floor ${f.toFixed(2)} + cap ${n}`, family: 'c', floor: f, cap: n, params: `floor=${f.toFixed(2)} cap=${n}` })
for (const f of floors) for (const k of [0.5, 1, 1.5, 2]) rules.push({ name: `floor ${f.toFixed(2)} + spread k=${k}`, family: 'd', floor: f, bar: (q) => q.best - k * (q.best - q.median), params: `floor=${f.toFixed(2)} k=${k}` })
for (const f of floors) for (const m of [0.03, 0.06, 0.1, 0.15]) rules.push({ name: `floor ${f.toFixed(2)} + margin ${m}`, family: 'e', floor: f, bar: (q) => q.best - m, params: `floor=${f.toFixed(2)} margin=${m}` })
for (const f of floors) for (const g of [0.02, 0.03, 0.05]) rules.push({ name: `floor ${f.toFixed(2)} + gap ${g}`, family: 'f', floor: f, gap: g, params: `floor=${f.toFixed(2)} gap=${g}` })
for (const f of floors) for (const [k, n] of [[1, 8], [1, 15], [1.5, 15]]) rules.push({ name: `floor ${f.toFixed(2)} + spread k=${k} + cap ${n}`, family: 'g', floor: f, cap: n, bar: (q) => q.best - k * (q.best - q.median), params: `floor=${f.toFixed(2)} k=${k} cap=${n}` })

for (const f of floors) for (const b of [4, 6, 8, 10, 15]) rules.push({ name: `floor ${f.toFixed(2)} + breadth <= ${b}`, family: 'h', floor: f, maxBreadth: b, params: `floor=${f.toFixed(2)} maxBreadth=${b}` })
for (const f of floors) for (const d of [0.1, 0.12, 0.14, 0.16, 0.18]) rules.push({ name: `floor ${f.toFixed(2)} + best-median >= ${d}`, family: 'i', floor: f, gate: (q) => q.best - q.median >= d, params: `floor=${f.toFixed(2)} minSpread=${d}` })
for (const f of floors) for (const z of [2, 2.5, 3, 3.5, 4]) rules.push({ name: `floor ${f.toFixed(2)} + z >= ${z}`, family: 'j', floor: f, gate: (q) => (q.best - q.mean) / q.sd >= z, params: `floor=${f.toFixed(2)} minZ=${z}` })
for (const f of floors) for (const [d, b, k] of [[0.12, 8, 1], [0.14, 8, 1], [0.12, 10, 1], [0.14, 10, 1], [0.12, 10, 1.5], [0.1, 8, 1]]) rules.push({ name: `floor ${f.toFixed(2)} + spread k=${k} + minSpread ${d} + breadth <= ${b}`, family: 'k', floor: f, bar: (q) => q.best - k * (q.best - q.median), gate: (q) => q.best - q.median >= d, maxBreadth: b, params: `floor=${f.toFixed(2)} k=${k} minSpread=${d} maxBreadth=${b}` })

for (const f of floors) for (const m of [undefined, 0.06, 0.1]) rules.push({ name: `floor ${f.toFixed(2)} + margin ${m ?? 'none'} + no stopword-only query`, family: 'm', floor: f, bar: m === undefined ? undefined : (q) => q.best - m, gate: (q) => !stopOnly(q), params: `floor=${f.toFixed(2)} margin=${m ?? 'none'} skipStopwordOnlyQueries` })

const SURFACES = [{ name: 'Cmd-K (limit 8)', limit: 8 }, { name: 'Search page (limit 50)', limit: 50 }]
const FAMILY = { a: 'current', b: 'floor only', c: 'floor + rank cap', d: 'floor + spread margin', e: 'floor + fixed margin', f: 'floor + score gap', g: 'floor + spread + cap', h: 'floor + breadth reject', i: 'floor + min spread gate', j: 'floor + z-score gate', k: 'floor + spread + gate + breadth', m: 'floor + margin + stopword-only gate' }
const row = (name, e) => `${name.padEnd(46)} all: P ${fmt(e.p)} R ${fmt(e.r)} F1 ${fmt(e.f1)} | meaning-only: P ${fmt(e.sem.p)} R ${fmt(e.sem.r)} F1 ${fmt(e.sem.f1)} empty ${(100 * e.sem.empty).toFixed(0).padStart(2)}% | noiseFP ${(100 * e.fp).toFixed(0).padStart(3)}%`

console.log('\n== Score distributions (cosine, best chunk) ==')
const rel = queries.filter((q) => q.type !== 'noise')
const noise = queries.filter((q) => q.type === 'noise')
const dist = (label, xs) => console.log(`${label.padEnd(46)} n=${String(xs.length).padStart(3)}  min ${fmt(Math.min(...xs))}  p5 ${fmt(pct(xs, 0.05))}  p10 ${fmt(pct(xs, 0.1))}  p25 ${fmt(pct(xs, 0.25))}  med ${fmt(pct(xs, 0.5))}  p75 ${fmt(pct(xs, 0.75))}  p90 ${fmt(pct(xs, 0.9))}  max ${fmt(Math.max(...xs))}`)
dist('noise queries: best chunk', noise.map((q) => q.best))
for (const t of ['paraphrase', 'topic', 'exact', 'name']) dist(`${t} queries: best chunk`, rel.filter((q) => q.type === t).map((q) => q.best))
dist('relevant queries: best chunk (all types)', rel.map((q) => q.best))
const relMeet = [], otherMeet = [], maybeMeet = []
for (const q of rel) for (const m of q.meetingScores) (q.relevant.includes(m.id) ? relMeet : q.maybe.includes(m.id) ? maybeMeet : otherMeet).push(m.s)
dist('every relevant meeting: its best chunk', relMeet)
dist('every "maybe" meeting: its best chunk', maybeMeet)
dist('irrelevant meetings: best chunk, relevant queries', otherMeet)
dist('noise queries: median of top chunks', noise.map((q) => q.median))
dist('relevant queries: median of top chunks', rel.map((q) => q.median))
console.log('\nnoise queries, best chunk, highest first:')
console.log('  ' + [...noise].sort((a, b) => b.best - a.best).map((q) => `${q.query}=${q.best.toFixed(3)}`).join('  '))
console.log('lowest relevant-query best chunk:')
console.log('  ' + [...rel].sort((a, b) => a.best - b.best).slice(0, 8).map((q) => `[${q.type}] ${q.query}=${q.best.toFixed(3)}`).join('\n  '))
console.log('\nfloor sweep (meeting level, floor only): share of relevant meetings kept / irrelevant kept / noise queries with any hit')
for (const f of floors) {
  const keepRel = relMeet.filter((s) => s >= f).length / relMeet.length
  const keepOther = otherMeet.filter((s) => s >= f).length / otherMeet.length
  const noiseHit = noise.filter((q) => q.best >= f).length / noise.length
  console.log(`  floor ${f.toFixed(2)}  relevant ${(100 * keepRel).toFixed(0).padStart(3)}%  irrelevant ${(100 * keepOther).toFixed(0).padStart(3)}%  noise ${(100 * noiseHit).toFixed(0).padStart(3)}%`)
}

// How well one number per query tells a meaning query (paraphrase/topic) from a noise query: the chance a random meaning
// query scores higher than a random noise query (0.5 = no help, 1 = perfect). "best" is what a floor uses.
console.log('\n== Feature separation: meaning queries vs noise queries (AUC) ==')
const sem = queries.filter((q) => SEMANTIC.has(q.type))
for (const f of Object.keys(queries[0].features)) {
  let win = 0
  for (const a of sem) for (const b of noise) win += a.features[f] > b.features[f] ? 1 : a.features[f] === b.features[f] ? 0.5 : 0
  console.log(`  ${f.padEnd(28)} AUC ${(win / (sem.length * noise.length)).toFixed(3)}   meaning med ${fmt(pct(sem.map((q) => q.features[f]), 0.5))}  noise med ${fmt(pct(noise.map((q) => q.features[f]), 0.5))}`)
}

const results = {}
for (const s of SURFACES) {
  console.log(`\n== ${s.name}: ${rel.length} relevant queries (macro P/R/F1; empty = relevant queries that returned nothing), ${noise.length} noise queries ==`)
  const all = rules.map((r) => ({ r, e: evalRule(r, s.limit) }))
  results[s.name] = all
  console.log(row(all[0].r.name, all[0].e) + '   <- current')
  const band = (xs) => xs.filter((x) => x.e.fp <= NOISE_MAX)
  console.log(`\nbest per family (noise FP <= ${100 * NOISE_MAX}%, by meaning-only F1; ties: higher floor):`)
  for (const fam of Object.keys(FAMILY)) {
    const c = band(all.filter((x) => x.r.family === fam)).sort((a, b) => b.e.sem.f1 - a.e.sem.f1 || b.r.floor - a.r.floor)[0]
    console.log(c ? row(`${FAMILY[fam]}: ${c.r.params}`, c.e) : `${FAMILY[fam]}: nothing within the noise limit`)
  }
  console.log(`\ntop 10 rules overall (noise FP <= ${100 * NOISE_MAX}%):`)
  for (const x of band(all).sort((a, b) => b.e.sem.f1 - a.e.sem.f1 || b.r.floor - a.r.floor).slice(0, 10)) console.log(row(x.r.params, x.e))
  console.log('\nfloor x fixed margin grid (cells: meaning-only P/R, noiseFP%); margin "none" is floor only:')
  console.log('  floor  ' + ['none', 0.03, 0.06, 0.1, 0.15].map((m) => String(m).padEnd(24)).join(''))
  for (const f of floors.filter((x) => x >= 0.58 && x <= 0.68)) {
    const cells = [undefined, 0.03, 0.06, 0.1, 0.15].map((m) => {
      const e = all.find((x) => x.r.floor === f && (m === undefined ? x.r.family === 'b' : x.r.family === 'e' && x.r.params.endsWith(`margin=${m}`))).e
      return `${e.sem.p.toFixed(2)}/${e.sem.r.toFixed(2)} fp${(100 * e.fp).toFixed(0).padStart(3)}`.padEnd(24)
    })
    console.log(`  ${f.toFixed(2)}   ${cells.join('')}`)
  }
  console.log(`\nwith the stopword-only query gate (cells: meaning-only P/R, noiseFP% as backchannel-queries/other-queries; ${noise.filter(stopOnly).length} of ${noise.length} noise queries are stopword-only):`)
  console.log('  floor  ' + ['none', 0.06, 0.1].map((m) => String(m).padEnd(30)).join(''))
  for (const f of floors.filter((x) => x >= 0.58 && x <= 0.68)) {
    const cells = ['none', 0.06, 0.1].map((m) => {
      const e = all.find((x) => x.r.floor === f && x.r.family === 'm' && x.r.params.includes(`margin=${m} `)).e
      return `${e.sem.p.toFixed(2)}/${e.sem.r.toFixed(2)} fp${(100 * e.fpStop).toFixed(0)}/${(100 * e.fpOther).toFixed(0)}`.padEnd(30)
    })
    console.log(`  ${f.toFixed(2)}   ${cells.join('')}`)
  }
  console.log('\nfloor only, every floor:')
  for (const x of all.filter((y) => y.r.family === 'b')) console.log(row(x.r.name, x.e))
}

// The recommended rules, side by side with the current one. margin is relative to the query's best chunk; skipStop
// drops queries made only of stopwords/backchannel before any search.
console.log('\n== Current vs recommended ==')
const stopGate = (q) => !stopOnly(q)
const named = [
  ['current (floor 0.58, margin 0.06)', { floor: 0.58, bar: (q) => q.best - 0.06 }],
  ['Cmd-K rec: floor 0.64, margin 0.06, skipStop', { floor: 0.64, bar: (q) => q.best - 0.06, gate: stopGate }],
  ['Cmd-K strict: floor 0.65, margin 0.06, skipStop', { floor: 0.65, bar: (q) => q.best - 0.06, gate: stopGate }],
  ['Page rec: floor 0.62, margin 0.10, skipStop', { floor: 0.62, bar: (q) => q.best - 0.10, gate: stopGate }],
  ['Page no margin: floor 0.62, skipStop', { floor: 0.62, gate: stopGate }],
  ['floor 0.62 only (no margin, no skipStop)', { floor: 0.62 }],
]
for (const s of SURFACES) {
  console.log(`\n${s.name}`)
  for (const [n, r] of named) {
    const e = evalRule(r, s.limit)
    console.log(row(n, e))
    console.log(`${''.padEnd(46)} recall by type: ${Object.entries(e.recallByType).map(([k, v]) => `${k} ${fmt(v)}`).join(', ')}; noise FP: stopword-only ${(100 * e.fpStop).toFixed(0)}%, other ${(100 * e.fpOther).toFixed(0)}%`)
  }
}
