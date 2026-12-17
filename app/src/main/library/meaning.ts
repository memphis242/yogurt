import type { Embedder } from './embedder'
import type { Indexer } from './indexer'
import type { Library, LibraryChunk } from './store'

/** chunks looked at for one search, before they are grouped by meeting */
const CHUNKS = 200

/**
 * Which meetings come up by meaning, and how sure: a meeting's best chunk decides. Only chunks within `margin` of the
 * best one found and at least `floor` count, so a question about something no meeting talked of brings up nothing
 * rather than whatever happens to be nearest. Both come from the catalog's embedding entry, since each model scores
 * on its own scale.
 */
export type MeaningOptions = { floor: number; margin: number }
/** when the catalog gives none: anything that is close relative to the best match */
export const MEANING_FLOOR = 0
export const MEANING_MARGIN = 0.1
export type MeaningHit = { meetingId: string; score: number; chunk: LibraryChunk }

export function createMeaningSearch(d: { embedder: Pick<Embedder, 'ready' | 'query'>; indexer: Pick<Indexer, 'vectors'>; library: Pick<Library, 'chunks'>; options: MeaningOptions }) {
  /** meetings by meaning, best first; within: only these meetings. Empty before the model is in or for a blank question */
  return async (question: string, o: { within?: Set<string>; limit?: number } = {}): Promise<MeaningHit[]> => {
    const q = question.trim()
    if (!q || !d.embedder.ready() || o.within?.size === 0) return []
    const v = await d.embedder.query(q)
    if (!v) return []
    const scored = d.indexer.vectors().scored(v, CHUNKS, o.within)
    if (!scored.length) return []
    const bar = Math.max(d.options.floor, scored[0].s - d.options.margin)
    const best = new Map<string, { id: number; s: number }>()
    const chunks = new Map(d.library.chunks(scored.filter((x) => x.s >= bar).map((x) => x.id)).map((c) => [c.id, c]))
    for (const x of scored) {
      const c = chunks.get(x.id)
      if (!c || best.has(c.meetingId)) continue
      best.set(c.meetingId, x)
    }
    return [...best].map(([meetingId, x]) => ({ meetingId, score: x.s, chunk: chunks.get(x.id)! })).slice(0, o.limit ?? 50)
  }
}
export type MeaningSearch = ReturnType<typeof createMeaningSearch>

/** reciprocal rank fusion of meeting lists: each adds 1 / (60 + rank); ties keep the order first seen */
export function fuseMeetings(lists: string[][], k = 60): string[] {
  const score = new Map<string, number>()
  for (const list of lists) list.forEach((id, rank) => score.set(id, (score.get(id) ?? 0) + 1 / (k + rank + 1)))
  return [...score.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id)
}

/** a meeting found by meaning alone, as search shows a hit: where it was found and the start of that piece */
export function meaningSnippet(c: LibraryChunk, max = 180): { field: 'transcript' | 'mine' | 'summary'; text: string } {
  const body = c.kind === 'transcript' ? c.text : c.text.replace(/^[^\n]*\n/, '')
  const flat = body.replace(/^#+\s*/gm, '').replace(/\*\*/g, '').replace(/\s+/g, ' ').trim()
  return { field: c.kind, text: flat.length > max ? flat.slice(0, max).replace(/\s+\S*$/, '') + '…' : flat }
}
