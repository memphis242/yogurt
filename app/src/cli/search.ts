import { existsSync } from 'node:fs'
import { VectorIndex } from '../main/library/vectors'
import { wordsOf } from '../main/library/retrieve'
import type { Embedder } from '../main/library/embedder'
import type { LibraryChunk } from '../main/library/store'
import { filteredMeetings } from './meetings'
import { embedding, embeddingKey, embeddingPath, inProcessEmbedder } from './embedder'
import { cleanNotes, localDate, offset, cut } from './format'
import { output, type Context } from './context'
import { limitOf, type Options } from './args'
import { contentWords, matchedWords, enoughWords, passageLines, windowsOf, rankPassages, meaningRanking, type Window } from './passages'

type SearchEmbedder = Pick<Embedder, 'model' | 'query' | 'unload'> & Partial<Pick<Embedder, 'docs'>>
type SearchDeps = { embedder?: () => Promise<SearchEmbedder>; floor?: number }
export type Passage = { meeting_id: string; title: string; started_at: string; kind: 'transcript' | 'summary' | 'notes'; start_ms: number | null; end_ms: number | null; at_ms: number | null; speakers: string[]; text: string; found: Array<'words' | 'meaning'>; score: number; similarity: number | null; words_matched: string[] }
export function excerpt(text: string, words: string[], full: boolean): string {
  if (full) return text
  const lines = text.split('\n'), at = Math.max(0, lines.findIndex(l => matchedWords(l, words).length))
  const line = lines.slice(Math.max(0, at - 1), at + 3).join('\n')
  const position = words.map(w => line.toLowerCase().indexOf(w)).filter(i => i >= 0)[0] ?? 0
  return line.slice(Math.max(0, position - 100), Math.max(0, position - 100) + 700)
}
/** One indexed query supplies matching chunks and stand-ins for unchunked meetings. */
export function wordCandidates(ctx: Context, ids: string[], words: string[]): LibraryChunk[] {
  if (!ids.length || !words.length) return []
  const match = words.map(w => `"${w}"*`).join(' OR ')
  const rows = ctx.store.db.prepare(`WITH hits AS (
    SELECT s.meeting_id, s.start_ms, s.end_ms, s.text, 'transcript' AS kind, segments_fts.rank AS rank
      FROM segments_fts JOIN segments s ON s.id = segments_fts.rowid WHERE segments_fts MATCH ? AND s.hidden = 0
    UNION ALL SELECT n.meeting_id, 0, 0, n.mine, 'mine', notes_fts.rank FROM notes_fts JOIN notes n ON n.id = notes_fts.rowid WHERE notes_fts MATCH ?
    UNION ALL SELECT n.meeting_id, 0, 0, n.enhanced, 'summary', notes_fts.rank FROM notes_fts JOIN notes n ON n.id = notes_fts.rowid WHERE notes_fts MATCH ?
  ) SELECT c.id, h.meeting_id, coalesce(c.start_ms, min(h.start_ms)) AS start_ms, coalesce(c.end_ms, max(h.end_ms)) AS end_ms,
    coalesce(c.text, group_concat(h.text, char(10))) AS text, h.kind, coalesce(c.speakers, '[]') AS speakers, min(h.rank) AS rank
    FROM hits h LEFT JOIN library_chunks c ON c.meeting_id = h.meeting_id AND c.kind = h.kind
      AND (h.kind != 'transcript' OR h.start_ms BETWEEN c.start_ms AND c.end_ms)
    WHERE h.meeting_id IN (SELECT value FROM json_each(?))
      AND (c.id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM library_chunks x WHERE x.meeting_id = h.meeting_id))
    GROUP BY coalesce(c.id, h.meeting_id || ':' || h.kind) ORDER BY rank LIMIT 1000`).all(match, words.map(w => `mine: "${w}"*`).join(' OR '), words.map(w => `enhanced: "${w}"*`).join(' OR '), JSON.stringify(ids))
  return rows.map((r, i) => ({ id: r.id == null ? -i - 1 : Number(r.id), meetingId: String(r.meeting_id), startMs: Number(r.start_ms), endMs: Number(r.end_ms), text: String(r.text), kind: r.kind as LibraryChunk['kind'], speakers: JSON.parse(String(r.speakers)) }))
}
/** At most two hundred windows are embedded, best candidates first. */
export async function closeReading(ctx: Context, chunks: LibraryChunk[], embedder: SearchEmbedder, query: Float32Array) {
  const best = new Map<number, { similarity: number; window: Window }>()
  if (!embedder.docs) return best
  const windows: Array<{ id: number; window: Window; document: string }> = []
  for (const chunk of chunks) {
    for (const window of windowsOf(passageLines(ctx, chunk))) {
      if (windows.length >= 200) break
      windows.push({ id: chunk.id, window, document: chunk.kind === 'transcript' ? window.text.replace(/^[^:\n]+: /gm, '') : window.text })
    }
    if (windows.length >= 200) break
  }
  for (let start = 0; start < windows.length; start += 8) {
    const batch = windows.slice(start, start + 8)
    const vectors = await embedder.docs(batch.map(w => ({ title: '', text: w.document })))
    if (!vectors) throw new Error('The embedding model returned no passage vectors')
    vectors.forEach((v, i) => {
      const similarity = v.reduce((sum, value, n) => sum + value * (query[n] ?? 0), 0), item = batch[i]
      if (similarity > (best.get(item.id)?.similarity ?? -Infinity)) best.set(item.id, { similarity, window: item.window })
    })
  }
  return best
}
export async function searchPassages(ctx: Context, query: string, options: Options, deps: SearchDeps = {}): Promise<Passage[]> {
  const limit = limitOf(options.limit, 10), meetings = filteredMeetings(ctx, options)
  const byId = new Map(meetings.map(m => [m.id, m])), ids = [...byId.keys()]
  const kinds = new Set((options.in as string[] | undefined)?.map(k => k === 'notes' ? 'mine' : k) ?? ['transcript', 'mine', 'summary'])
  const content = wordsOf(query), words = content.length ? content : [...new Set(contentWords(query))]
  const candidates = wordCandidates(ctx, ids, words).filter(c => kinds.has(c.kind))
  for (const [i, meeting] of meetings.entries()) {
    if (kinds.has('mine') && enoughWords(matchedWords(meeting.title, words).length, words.length) && !candidates.some(c => c.meetingId === meeting.id && enoughWords(matchedWords(c.text, words).length, words.length))) candidates.push({ id: -1000000 - i, meetingId: meeting.id, kind: 'mine', text: meeting.title, startMs: 0, endMs: 0, speakers: [] })
  }
  const wordRank = candidates.map(c => ({ id: c.id, matched: matchedWords(c.text, words) })).filter(w => enoughWords(w.matched.length, words.length)).sort((a, b) => b.matched.length - a.matched.length)
  const chunks = new Map(candidates.map(c => [c.id, c]))
  let scores = new Map<number, { similarity: number; window?: Window }>()
  if (!options['words-only']) {
    let embedder: SearchEmbedder | undefined
    try {
      if (!deps.embedder && !existsSync(embeddingPath(ctx.models))) throw new Error(`embedding model missing at ${embeddingPath(ctx.models)}; download it in Yogurt`)
      const rows = deps.embedder ? undefined : ctx.library.vectors(embeddingKey())
      if (rows && !rows.length) throw new Error('no vectors from the current embedding model; let Yogurt index this library')
      embedder = await (deps.embedder ? deps.embedder() : inProcessEmbedder(ctx.models))
      const vectors = rows ?? ctx.library.vectors(embedder.model())
      if (!vectors.length) throw new Error('no vectors from the current embedding model; let Yogurt index this library')
      const index = new VectorIndex(), groups = new Map<string, typeof vectors>()
      for (const v of vectors) {
        if (!byId.has(v.meetingId) || !kinds.has(v.kind)) continue
        const group = groups.get(v.meetingId) ?? []; group.push(v); groups.set(v.meetingId, group)
      }
      for (const [id, group] of groups) index.set(id, group)
      const vector = await embedder.query(query)
      if (!vector) throw new Error('The embedding model could not read the query')
      const near = index.scored(vector, options.quick ? 100 : 16)
      for (const c of ctx.library.chunks(near.map(n => n.id))) chunks.set(c.id, c)
      if (options.quick || !embedder.docs) scores = new Map(near.map(n => [n.id, { similarity: n.s }]))
      else {
        const order = [...new Set([...near.map(n => n.id), ...wordRank.slice(0, 8).map(w => w.id)])]
        scores = await closeReading(ctx, order.map(id => chunks.get(id)!), embedder, vector)
      }
    } catch (error) { ctx.err(`Searching words only: ${(error as Error).message.replace(/\s+/g, ' ')}\n`) }
    finally { await embedder?.unload() }
  }
  const meaning = meaningRanking(scores, deps.floor ?? embedding.page.floor, embedding.page.margin)
  const wordSet = new Set(wordRank.map(w => w.id)), meaningSet = new Set(meaning.map(m => m.id))
  return rankPassages(wordRank.map(w => ({ id: w.id, coverage: w.matched.length / words.length })), meaning).slice(0, limit).map(rank => {
    const c = chunks.get(rank.id)!, m = byId.get(c.meetingId)!, lines = passageLines(ctx, c)
    const bestWord = [...lines].sort((a, b) => matchedWords(b.text, words).length - matchedWords(a.text, words).length)[0]
    let window = (meaningSet.has(c.id) ? scores.get(c.id)?.window : undefined) ?? (bestWord ? { text: bestWord.text, start: bestWord.start, end: bestWord.end } : { text: cleanNotes(c.text), start: null, end: null })
    const at = lines.findIndex(line => line.start === window.start)
    if (meaningSet.has(c.id) && c.kind === 'transcript' && at > 0 && lines[at - 1].speaker === lines[at].speaker) {
      window = { ...window, start: lines[at - 1].start, text: lines[at - 1].text + '\n' + window.text }
    }
    const speakers = [...new Set(lines.filter(line => options.full || line.start !== null && window.start !== null && line.start >= window.start && line.start <= (window.end ?? window.start)).flatMap(line => line.speaker ? [line.speaker] : []))]
    return {
      meeting_id: m.id, title: m.title, started_at: new Date(m.startedAt).toISOString(),
      kind: c.kind === 'mine' ? 'notes' : c.kind,
      start_ms: c.kind === 'transcript' ? options.full ? c.startMs : window.start ?? c.startMs : null,
      end_ms: c.kind === 'transcript' ? options.full ? c.endMs : window.end ?? c.endMs : null,
      at_ms: c.kind === 'transcript' ? options.full ? c.startMs : window.start ?? c.startMs : null,
      speakers, text: options.full ? lines.map(l => l.text).join('\n') : window.text,
      found: [...(wordSet.has(c.id) ? ['words' as const] : []), ...(meaningSet.has(c.id) ? ['meaning' as const] : [])],
      score: rank.score, similarity: scores.get(c.id)?.similarity ?? null,
      words_matched: matchedWords(c.text, words),
    }
  })
}
export async function searchCommand(ctx: Context, query: string, options: Options): Promise<void> {
  const data = await searchPassages(ctx, query, options), top = data.find(p => p.kind === 'transcript')
  const highlight = (text: string) => ctx.color ? text.replace(/[\p{L}\p{N}]+/gu, word => matchedWords(word, wordsOf(query)).length ? `\x1b[1;33m${word}\x1b[0m` : word) : text
  output(ctx, data, data.length ? data.map((p, i) => `${i + 1}. ${p.meeting_id.slice(0, 8)}  ${localDate(Date.parse(p.started_at))}\n${cut(p.title, ctx.width)}\n${p.kind}${p.start_ms !== null ? ` ${offset(p.start_ms)}-${offset(p.end_ms!)} · ${p.speakers.join(', ')}` : ''} · ${p.found.join(' + ')}\n${highlight(p.text)}`).join('\n\n') + (top ? `\n\nRead on: yogurt transcript ${top.meeting_id.slice(0, 8)} --from ${offset(top.at_ms!)}` : `\n\nRead on: yogurt show ${data[0].meeting_id.slice(0, 8)}`) : 'No passages found.')
}
