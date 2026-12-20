// Shared by calibrate.mjs, heldout.mjs and scale.mjs (dev only; nothing in src/ imports it): chunking and prompts as
// the app does them, the embedding model with a disk cache, how a query reaches meaning search, and the selection rule.
//
// Faithful copies (kept in step by hand; see the file named in each comment):
//   chunkTranscript / chunkNotes   src/main/library/chunks.ts   (CHUNK_WORDS = 300)
//   docText / queryText / toVector src/main/library/vectors.ts  (prompts from catalog/catalog.json "embedding")
//   selection                      src/main/library/meaning.ts  (score top 200 chunks, floor + margin, best chunk per meeting)
//   the small-talk gate            src/main/library/smallTalk.ts (imported, not copied)

import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { smallTalk } from '../../src/main/library/smallTalk.ts'

export { smallTalk }
export const here = new URL('.', import.meta.url)
export const catalogEmbedding = JSON.parse(readFileSync(new URL('../../../catalog/catalog.json', here), 'utf8')).embedding
const FORMAT = { query: catalogEmbedding.query, document: catalogEmbedding.document, maxChars: catalogEmbedding.maxChars }
export const DIMS = catalogEmbedding.dims
export const CONTEXT = 512
export const SPARE = 8
export const LIMIT_TOKENS = CONTEXT - SPARE
export const DEFAULT_CACHE = '/tmp/yogurt-meaning-calibration-cache.json'
export const SURFACES = [{ name: 'Cmd-K (limit 8)', key: 'palette', limit: 8 }, { name: 'Search page (limit 50)', key: 'page', limit: 50 }]
export const loadDataset = () => JSON.parse(readFileSync(new URL('dataset.json', here), 'utf8')).meetings
export const loadQueries = () => JSON.parse(readFileSync(new URL('queries.json', here), 'utf8')).queries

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
export function chunkTranscript(segments, CHUNK_WORDS) {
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
export function chunkNotes(markdown, kind, CHUNK_WORDS) {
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
export function chunkMeeting(m, CHUNK_WORDS) {
  return [...chunkTranscript(m.transcript, CHUNK_WORDS), ...chunkNotes(m.notes, 'mine', CHUNK_WORDS), ...chunkNotes(m.summary, 'summary', CHUNK_WORDS)]
}


// ---- prompts (vectors.ts + embedder.ts) -------------------------------------------------------------------
const fill = (template, v) => template.replace(/\{(\w+)\}/g, (all, k) => v[k] ?? all)
export const queryText = (q) => fill(FORMAT.query, { query: q }).slice(0, FORMAT.maxChars)
export const docText = (title, text) => {
  const t = title.trim()
  return (t ? fill(FORMAT.document, { title: t, text }) : fill(FORMAT.document, { title: /\w\s*:\s*\{title\}/.test(FORMAT.document) ? 'none' : '', text }).trim()).slice(0, FORMAT.maxChars)
}


// ---- statistics -------------------------------------------------------------------------------------------------
export const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN }
export const mean = (xs) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1)
export const fmt = (x) => x.toFixed(3)
export const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s }

// ---- model and cache ----------------------------------------------------------------------------------------------
/** The embedding model with a disk cache of vectors keyed by text hash (the cache lives outside the repo). */
export async function openEmbedder(modelPath, cachePath = DEFAULT_CACHE) {
  if (!modelPath || !existsSync(modelPath)) {
    console.error(`calibrate: pass --model <path to the BGE small en v1.5 q8_0 GGUF> (got ${modelPath ?? 'nothing'}); README.md says how to download and verify it`)
    process.exit(2)
  }
  let llamaModule
  try { llamaModule = await import(new URL('../../../node_modules/node-llama-cpp/dist/index.js', here).href) } catch { llamaModule = await import('node-llama-cpp') }
  const llama = await llamaModule.getLlama({ gpu: false })
  const model = await llama.loadModel({ modelPath })
  const tokens = (text) => model.tokenize(text).length
  const clipToTokens = (text) => {
    const t = model.tokenize(text)
    return t.length <= LIMIT_TOKENS ? text : model.detokenize(t.slice(0, LIMIT_TOKENS))
  }
  const cacheKey = `${modelPath.split('/').pop()}:${statSync(modelPath).size}:${DIMS}`
  let cache = { key: cacheKey, vectors: {} }
  if (existsSync(cachePath)) {
    try { const c = JSON.parse(readFileSync(cachePath, 'utf8')); if (c.key === cacheKey) cache = c } catch (e) { console.error(`calibrate: ignoring unreadable cache ${cachePath}: ${e.message}`) }
  }
  const sha = (s) => createHash('sha1').update(s).digest('hex')
  const pack = (v) => Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64')
  const unpack = (b) => { const buf = Buffer.from(b, 'base64'); return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)) }
  let ctx
  let clipped = 0
  let fresh = 0
  const embed = async (text) => {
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
    fresh++
    return v
  }
  return { tokens, embed, save: () => writeFileSync(cachePath, JSON.stringify(cache)), cachePath, clipped: () => clipped, fresh: () => fresh }
}

// ---- how a query reaches meaning search (searchIpc.ts plan + meaning.ts) ---------------------------------------
// The app takes the people and dates a query names out of it (store.parseSearch) and searches by meaning only the words
// left, and only if they are at least 3 characters (searchIpc.ts `meaningful`) and not small talk (meaning.ts).
// Dates are taken out by the app's own parser (src/shared/searchQuery.ts, run directly by Node). People are the speakers'
// first names in the library plus every name-type query (the real matcher knows the user's people index and locale).
import { parseSearchQuery } from '../../src/shared/searchQuery.ts'
const NOW = new Date(2026, 5, 15)
const personNames = (meetings, queries) => new Set([
  ...meetings.flatMap((m) => m.transcript.map((s) => s.speaker)).filter((s) => s && s !== 'You' && s !== 'Them'),
  ...queries.filter((q) => q.type === 'name').map((q) => q.query),
].map((n) => n.toLowerCase()))
/** the text of a query that is left once the people and dates it names are taken out */
export function leftover(query, names) {
  const noNames = query.replace(/[\p{L}\p{N}']+/gu, (w) => names.has(w.toLowerCase().replace(/'s$/, '')) ? ' ' : w)
  return parseSearchQuery(noNames, { now: NOW, locale: 'en-US', language: 'en-US' }).text.replace(/\s+/g, ' ').trim()
}
/** why a query never reaches meaning search: '' (it does), 'short' (under 3 characters left, or a title being typed) or 'small talk' */
export const reachReason = (text) => text.length < 3 ? 'short' : smallTalk(text) ? 'small talk' : ''
/** queries with the text the app would embed (q.text) and why it is not searched by meaning, if it is not (q.skip) */
export function readQueries(queries, meetings) {
  const names = personNames(meetings, queries)
  return queries.map((q) => { const text = leftover(q.query, names); return { ...q, text, skip: reachReason(text) } })
}

// ---- scoring ---------------------------------------------------------------------------------------------------
/** chunks: [{ meetingId, v }]. Each query gets its best chunk score per meeting among the TOP closest chunks, best first. */
export function scoreQueries(queries, chunks, TOP = 200) {
  return queries.map((q) => {
    const scored = chunks.map((c) => ({ s: dot(q.v, c.v), meetingId: c.meetingId })).sort((a, b) => b.s - a.s).slice(0, TOP)
    const seen = new Map()
    for (const x of scored) if (!seen.has(x.meetingId)) seen.set(x.meetingId, x.s)
    const ss = scored.map((x) => x.s)
    const m = mean(ss)
    return { ...q, scored, best: scored[0].s, median: pct(ss, 0.5), mean: m, sd: Math.sqrt(mean(ss.map((x) => (x - m) ** 2))), meetingScores: [...seen].map(([id, s]) => ({ id, s })) }
  })
}

// ---- rules ---------------------------------------------------------------------------------------------------
// A rule is a chunk-score bar (a function of the query's scored chunks), then optional meeting-level gap and cap.
// The meetings are each one's best chunk, best first, cut to the surface's limit.
export function select(rule, q, limit) {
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
/** the app's rule: floor, then a margin behind the best chunk (queries are expected to be filtered by readQueries already) */
export const floorMargin = (floor, margin) => ({ floor, bar: (q) => q.best - margin })
export const SEMANTIC = new Set(['paraphrase', 'topic']) // what keyword search cannot find; exact terms and names are its job

/** Macro P/R/F1 over relevant queries (an empty answer scores 0), noise false positives, per query type recall. */
export function evaluate(rule, limit, queries) {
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
  const fpOf = (qs) => qs.length ? qs.filter((q) => select(rule, q, limit).length > 0).length / qs.length : 0
  const stopNoise = noise.filter((q) => smallTalk(q.text ?? q.query))
  const sum = (a) => ({ p: mean(a.P), r: mean(a.R), f1: mean(a.F), empty: a.empty / (a.P.length || 1), n: a.P.length })
  return { ...sum(acc.all), sem: sum(acc.sem), fp: fpOf(noise), noiseN: noise.length, fpStop: fpOf(stopNoise), fpOther: fpOf(noise.filter((q) => !stopNoise.includes(q))), recallByType: Object.fromEntries(Object.entries(perType).map(([k, v]) => [k, mean(v)])) }
}
