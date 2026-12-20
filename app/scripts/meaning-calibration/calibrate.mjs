// Dev-only calibration of "search by meaning": embeds a synthetic meeting library and labeled queries with the real
// embedding model, then compares selection rules (which meetings a query returns) at two surfaces.
//
//   node scripts/meaning-calibration/calibrate.mjs --model /path/to/bge-small-en-v1.5-q8_0.gguf [--cache FILE] [--top 200] [--noise-max 0.1]
//
// Run from app/. See README.md. Nothing here is imported by the app.
//
// Faithful copies (kept in step by hand; see the file named in each comment):
//   chunkTranscript / chunkNotes   src/main/library/chunks.ts   (CHUNK_WORDS = 300)
//   docText / queryText / toVector src/main/library/vectors.ts  (prompts from catalog/catalog.json "embedding")
//   selection                      src/main/library/meaning.ts  (score top 200 chunks, floor + margin, best chunk per meeting)

import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { parseArgs } from 'node:util'

const here = new URL('.', import.meta.url)
const { values: args } = parseArgs({
  options: {
    model: { type: 'string' },
    cache: { type: 'string', default: '/tmp/yogurt-meaning-calibration-cache.json' },
    top: { type: 'string', default: '200' },
    'noise-max': { type: 'string', default: '0.1' },
  },
})
if (!args.model || !existsSync(args.model)) {
  console.error(`calibrate: pass --model <path to the BGE small en v1.5 q8_0 GGUF> (got ${args.model ?? 'nothing'}); README.md says how to download and verify it`)
  process.exit(2)
}
const TOP = Number(args.top)
const NOISE_MAX = Number(args['noise-max'])
const CONTEXT = 512
const SPARE = 8
const catalog = JSON.parse(readFileSync(new URL('../../../catalog/catalog.json', here), 'utf8')).embedding
const FORMAT = { query: catalog.query, document: catalog.document, maxChars: catalog.maxChars }
const DIMS = catalog.dims
const { meetings } = JSON.parse(readFileSync(new URL('dataset.json', here), 'utf8'))
const { queries } = JSON.parse(readFileSync(new URL('queries.json', here), 'utf8'))

// ---- chunking (chunks.ts) ----------------------------------------------------------------------------------
const count = (s) => s.split(/\s+/).filter(Boolean).length
const who = (s) => s.speaker || 'Them'
function transcriptText(segs) {
  let text = '', last
  for (const s of segs) {
    const w = who(s)
    text += w === last ? ' ' : `${last === undefined ? '' : '\n'}${w}: `
    text += s.text
    last = w
  }
  return text
}
function chunkTranscript(segments, CHUNK_WORDS) {
  const units = []
  for (const s of segments) {
    const last = units.at(-1)
    const words = last ? last.reduce((n, x) => n + count(x.text), 0) : 0
    if (last && who(last[0]) === who(s) && words + count(s.text) <= CHUNK_WORDS) last.push(s); else units.push([s])
  }
  const chunks = []
  let size = 0
  for (const u of units) {
    const n = u.reduce((k, x) => k + count(x.text), 0)
    const last = chunks.at(-1)
    if (last && size + n <= CHUNK_WORDS) { last.push(...u); size += n } else { chunks.push([...u]); size = n }
  }
  return chunks.map((c) => ({ text: transcriptText(c), kind: 'transcript' }))
}
const NOTES_LABEL = { mine: 'Your notes:', summary: 'Summary:' }
function chunkNotes(markdown, kind, CHUNK_WORDS) {
  const text = markdown.replace(/<\/?mine>/g, '').replace(/\r\n?/g, '\n').trim()
  if (!text) return []
  const blocks = text.split(/\n(?=#{1,6}\s)|\n\s*\n/).map((b) => b.trim()).filter(Boolean)
  const pieces = blocks.flatMap((b) => {
    if (count(b) <= CHUNK_WORDS) return [b]
    const out = []
    let cur = ''
    for (const sentence of b.split(/(?<=[.!?。！？])\s+|\n/)) {
      if (cur && count(cur) + count(sentence) > CHUNK_WORDS) { out.push(cur); cur = '' }
      cur = cur ? `${cur} ${sentence}` : sentence
      while (count(cur) > CHUNK_WORDS) { const w = cur.split(/\s+/); out.push(w.slice(0, CHUNK_WORDS).join(' ')); cur = w.slice(CHUNK_WORDS).join(' ') }
    }
    if (cur) out.push(cur)
    return out
  })
  const chunks = []
  let size = 0
  for (const p of pieces) {
    const n = count(p)
    if (chunks.length && size + n <= CHUNK_WORDS) { chunks[chunks.length - 1] += `\n${p}`; size += n } else { chunks.push(p); size = n }
  }
  return chunks.map((c) => ({ text: `${NOTES_LABEL[kind]}\n${c}`, kind }))
}
function chunkMeeting(m, CHUNK_WORDS) {
  return [...chunkTranscript(m.transcript, CHUNK_WORDS), ...chunkNotes(m.notes, 'mine', CHUNK_WORDS), ...chunkNotes(m.summary, 'summary', CHUNK_WORDS)]
}

// ---- prompts (vectors.ts + embedder.ts) -------------------------------------------------------------------
const fill = (template, v) => template.replace(/\{(\w+)\}/g, (all, k) => v[k] ?? all)
const queryText = (q) => fill(FORMAT.query, { query: q }).slice(0, FORMAT.maxChars)
const docText = (title, text) => {
  const t = title.trim()
  return (t ? fill(FORMAT.document, { title: t, text }) : fill(FORMAT.document, { title: /\w\s*:\s*\{title\}/.test(FORMAT.document) ? 'none' : '', text }).trim()).slice(0, FORMAT.maxChars)
}

// ---- model --------------------------------------------------------------------------------------------------
let llamaModule
try { llamaModule = await import(new URL('../../../node_modules/node-llama-cpp/dist/index.js', here).href) } catch { llamaModule = await import('node-llama-cpp') }
const llama = await llamaModule.getLlama({ gpu: false })
const model = await llama.loadModel({ modelPath: args.model })
const tokens = (text) => model.tokenize(text).length
const clipToTokens = (text) => {
  const limit = CONTEXT - SPARE
  const t = model.tokenize(text)
  return t.length <= limit ? text : model.detokenize(t.slice(0, limit))
}
const stat = statSync(args.model)
const cacheKey = `${args.model.split('/').pop()}:${stat.size}:${DIMS}`
let cache = { key: cacheKey, vectors: {} }
if (existsSync(args.cache)) {
  try { const c = JSON.parse(readFileSync(args.cache, 'utf8')); if (c.key === cacheKey) cache = c } catch (e) { console.error(`calibrate: ignoring unreadable cache ${args.cache}: ${e.message}`) }
}
const sha = (s) => createHash('sha1').update(s).digest('hex')
const pack = (v) => Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64')
const unpack = (b) => { const buf = Buffer.from(b, 'base64'); return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)) }
let ctx
let clipped = 0
async function embed(text) {
  const k = sha(text)
  if (cache.vectors[k]) return unpack(cache.vectors[k])
  ctx ??= await model.createEmbeddingContext({ contextSize: CONTEXT })
  const clip = clipToTokens(text)
  if (clip !== text) clipped++
  const raw = (await ctx.getEmbeddingFor(clip)).vector
  const v = Float32Array.from(Array.prototype.slice.call(raw, 0, DIMS))
  let n = 0; for (const x of v) n += x * x
  n = Math.sqrt(n) || 1
  for (let i = 0; i < v.length; i++) v[i] /= n
  cache.vectors[k] = pack(v)
  return v
}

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

const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN }
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1)

// ---- token counts (does a chunk fit the context?) -----------------------------------------------------------
const LIMIT = CONTEXT - SPARE
function tokenReport(CHUNK_WORDS) {
  const t = []
  for (const m of meetings) for (const c of chunkMeeting(m, CHUNK_WORDS)) t.push(tokens(docText(m.title, c.text)))
  return { n: t.length, max: Math.max(...t), p95: pct(t, 0.95), p99: pct(t, 0.99), over: t.filter((x) => x > LIMIT).length / t.length }
}
console.log(`\n== Tokens per embedded document (title line + chunk, after the ${FORMAT.maxChars}-char cut; limit ${LIMIT} = ${CONTEXT} context - ${SPARE} spare) ==`)
console.log('CHUNK_WORDS  chunks   max   p95   p99   over-limit')
let fits
for (const w of [300, 250, 220, 200, 180, 150, 120, 100]) {
  const r = tokenReport(w)
  if (r.p99 <= LIMIT && fits === undefined) fits = w
  console.log(`${String(w).padStart(11)}  ${String(r.n).padStart(6)}  ${String(r.max).padStart(4)}  ${String(r.p95).padStart(4)}  ${String(r.p99).padStart(4)}   ${(100 * r.over).toFixed(1)}%`)
}
console.log(`largest CHUNK_WORDS in that list with p99 <= ${LIMIT}: ${fits ?? 'none'}`)

// ---- embeddings ---------------------------------------------------------------------------------------------
const t0 = Date.now()
for (const c of chunks) c.v = await embed(c.doc)
for (const q of queries) q.v = await embed(queryText(q.query))
writeFileSync(args.cache, JSON.stringify(cache))
console.log(`\nembedded ${chunks.length + queries.length} texts (${clipped} clipped to ${LIMIT} tokens) in ${((Date.now() - t0) / 1000).toFixed(1)}s; cache ${args.cache}`)

// ---- scoring -------------------------------------------------------------------------------------------------
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s }
for (const q of queries) {
  const scored = chunks.map((c) => ({ s: dot(q.v, c.v), meetingId: c.meetingId })).sort((a, b) => b.s - a.s).slice(0, TOP)
  q.scored = scored
  q.best = scored[0].s
  q.median = pct(scored.map((x) => x.s), 0.5)
  q.mean = mean(scored.map((x) => x.s))
  q.sd = Math.sqrt(mean(scored.map((x) => (x.s - q.mean) ** 2)))
  const top = (n) => mean(scored.slice(0, n).map((x) => x.s))
  q.features = {
    best: q.best,
    'best - median': q.best - q.median,
    'z-score of best': (q.best - q.mean) / q.sd,
    'best - mean(top5 chunks)': q.best - top(5),
    'best - mean(top10 chunks)': q.best - top(10),
    'best - mean(top25 chunks)': q.best - top(25),
  }
  // best chunk score per meeting, best first
  const seen = new Map()
  for (const x of scored) if (!seen.has(x.meetingId)) seen.set(x.meetingId, x.s)
  q.meetingScores = [...seen].map(([id, s]) => ({ id, s }))
}
if (chunks.length < TOP) console.log(`note: the library has ${chunks.length} chunks, fewer than the ${TOP} scored per query, so "median of the top ${TOP}" is the median of all chunks here; a bigger library has a higher one`)

// ---- rules ---------------------------------------------------------------------------------------------------
// A rule is a chunk-score bar (a function of the query's scored chunks), then optional meeting-level gap and cap.
// The meetings are each one's best chunk, best first, cut to the surface's limit.
function select(rule, q, limit) {
  if (rule.gate && !rule.gate(q)) return []
  const bar = Math.max(rule.floor, rule.bar ? rule.bar(q) : -Infinity)
  let list = q.meetingScores.filter((m) => m.s >= bar)
  // a query that a great many meetings answer is a generic one ("okay", "meeting"): nothing is a good answer
  if (rule.maxBreadth !== undefined && list.length > rule.maxBreadth) return []
  if (rule.gap !== undefined) {
    const keep = []
    for (const m of list) { if (keep.length && keep.at(-1).s - m.s > rule.gap) break; keep.push(m) }
    list = keep
  }
  if (rule.cap !== undefined) list = list.slice(0, rule.cap)
  return list.slice(0, limit).map((m) => m.id)
}
// Words that carry no topic: acknowledgements, greetings and function words. A query made only of these ("okay",
// "sounds good", "thanks") has nothing to look up by meaning, however well it matches meetings' small talk.
const STOP = new Set('a an and are as at be but by do for from i if in is it its me my no nope not of ok okay on or so that the then there this to us we well what with yes yeah yep you your hello hi hey thanks thank sorry bye goodbye good great cool sure um uh hmm mm right alright please sounds worries fine nice welcome'.split(' '))
const stopOnly = (q) => q.query.toLowerCase().split(/[^a-z']+/).filter(Boolean).every((w) => STOP.has(w))
const SEMANTIC = new Set(['paraphrase', 'topic']) // what keyword search cannot find; exact terms and names are its job
function evaluate(rule, limit) {
  const acc = { all: { P: [], R: [], F: [], empty: 0 }, sem: { P: [], R: [], F: [], empty: 0 } }
  const perType = {}
  for (const q of queries.filter((x) => x.type !== 'noise')) {
    const first = select(rule, q, limit)
    const got = first.filter((id) => !q.maybe.includes(id))
    const tp = got.filter((id) => q.relevant.includes(id)).length
    const p = got.length ? tp / got.length : 0
    const r = tp / Math.min(q.relevant.length, limit)
    const f = p + r ? (2 * p * r) / (p + r) : 0
    for (const k of SEMANTIC.has(q.type) ? ['all', 'sem'] : ['all']) { acc[k].P.push(p); acc[k].R.push(r); acc[k].F.push(f); if (!first.length) acc[k].empty++ }
    ;(perType[q.type] ??= []).push(r)
  }
  const noise = queries.filter((x) => x.type === 'noise')
  const fp = noise.filter((q) => select(rule, q, limit).length > 0).length / noise.length
  const stopNoise = noise.filter(stopOnly), otherNoise = noise.filter((q) => !stopOnly(q))
  const fpStop = stopNoise.filter((q) => select(rule, q, limit).length > 0).length / stopNoise.length
  const fpOther = otherNoise.filter((q) => select(rule, q, limit).length > 0).length / otherNoise.length
  const sum = (a) => ({ p: mean(a.P), r: mean(a.R), f1: mean(a.F), empty: a.empty / a.P.length })
  return { ...sum(acc.all), sem: sum(acc.sem), fp, fpStop, fpOther, recallByType: Object.fromEntries(Object.entries(perType).map(([k, v]) => [k, mean(v)])) }
}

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
const fmt = (x) => x.toFixed(3)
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
  const all = rules.map((r) => ({ r, e: evaluate(r, s.limit) }))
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
    const e = evaluate(r, s.limit)
    console.log(row(n, e))
    console.log(`${''.padEnd(46)} recall by type: ${Object.entries(e.recallByType).map(([k, v]) => `${k} ${fmt(v)}`).join(', ')}; noise FP: stopword-only ${(100 * e.fpStop).toFixed(0)}%, other ${(100 * e.fpOther).toFixed(0)}%`)
  }
}
