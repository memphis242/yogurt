import type { Embedder } from './embedder'
import type { Indexer } from './indexer'
import type { Library, LibraryChunk } from './store'
import type { ChunkKind } from './chunks'
import { smallTalk } from './smallTalk'

/** chunks looked at for one search, before they are grouped by meeting */
const CHUNKS = 200

/**
 * Which meetings come up by meaning, and how sure: a meeting's best chunk decides. Only chunks at least `floor` close
 * and within `margin` of the best one found count, so a question about something no meeting talked of brings up
 * nothing rather than whatever happens to be nearest. ⌘K (palette) has a higher floor and a narrower margin than the
 * search page, so its few rows go to the closest meetings. Both come from the catalog's embedding entry, since each
 * model scores on its own scale (app/scripts/meaning-calibration measures them).
 */
export type MeaningBar = { floor: number; margin: number }
export type MeaningOptions = { palette: MeaningBar; page: MeaningBar }

export type MeaningHit = { meetingId: string; score: number; chunk: LibraryChunk }

export function createMeaningSearch(d: { embedder: Pick<Embedder, 'ready' | 'query'>; indexer: Pick<Indexer, 'vectors' | 'ensure'>; library: Pick<Library, 'chunks'>; options: MeaningOptions }) {
  /**
   * meetings by meaning, best first; within: only these meetings; kind: only chunks of this kind (the transcript, the
   * person's notes or the summary); palette: ⌘K's few rows. Empty before the model is in or for a blank question
   */
  return async (question: string, o: { within?: Set<string>; limit?: number; kind?: ChunkKind; palette?: boolean } = {}): Promise<MeaningHit[]> => {
    const q = question.trim()
    if (!q || smallTalk(q) || !d.embedder.ready() || o.within?.size === 0) return []
    const bar = o.palette ? d.options.palette : d.options.page
    const v = await d.embedder.query(q)
    if (!v) return []
    const scored = d.indexer.vectors().scored(v, CHUNKS, o.within, o.kind)
    // YOGURT_MEANING_SCORES=1 (development): how the scores fell, to check the floors on a real library. Numbers only,
    // never the question or a meeting's text
    if (process.env.YOGURT_MEANING_SCORES === '1') console.info('SEARCH', `meaning scores (${o.palette ? 'palette' : 'page'}, floor ${bar.floor}, margin ${bar.margin}, ${q.split(/\s+/).length} words): top ${scored.slice(0, 10).map((x) => x.s.toFixed(3)).join(' ')}; ${scored.filter((x) => x.s >= bar.floor).length} of ${scored.length} over the floor`)
    const over = scored.filter((x) => x.s >= bar.floor)
    if (!over.length) return []
    // the meetings found are brought in step first, so a piece of text taken out since (a trimmed part, an edited
    // note) is never found or shown, even before the index job has run
    await d.indexer.ensure([...new Set(d.library.chunks(over.map((x) => x.id)).map((c) => c.meetingId))])
    const chunks = new Map(d.library.chunks(over.map((x) => x.id)).map((c) => [c.id, c]))
    const kept = over.filter((x) => chunks.has(x.id))
    if (!kept.length) return []
    const least = kept[0].s - bar.margin
    const best = new Map<string, { id: number; s: number }>()
    for (const x of kept) {
      if (x.s < least) break
      const c = chunks.get(x.id)!
      if (!best.has(c.meetingId)) best.set(c.meetingId, x)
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
