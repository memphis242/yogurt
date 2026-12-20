import type { AskThread } from './agentTools'
import type { Store } from '../store'
import { meetingWords, respell } from '../vocab'
import type { Library } from './store'
import type { Indexer } from './indexer'
import type { Embedder } from './embedder'
import { parseFilters, type Filters } from './filters'
import { questionKind, type Kind } from './kind'
import { fuse } from './vectors'

/** chunks given to the model for a "find" question */
export const FIND_CHUNKS = 12
/** of those, the most that are pieces of notes or summaries */
const FIND_NOTES = 4
/** meetings whose notes go to the model for an "across" question (newest first when dated, best first otherwise) */
export const ACROSS_MEETINGS = 12
const UNDATED_MEETINGS = 8
/** meetings given for an "overview" question (how one went), best first, each with its notes and best chunks */
export const OVERVIEW_MEETINGS = 3
const OVERVIEW_CHUNKS = 4
/** each search's list before fusing */
const EACH = 50

/** a piece the answer can use and cite: a chunk of transcript (atMs: where it starts) or a meeting's notes (atMs null) */
export type Item = { meetingId: string; title: string; startedAt: number; atMs: number | null; text: string; transcriptRange?: { startMs: number; endMs: number } }
export type Retrieved = { kind: Kind; filters: Filters; items: Item[] }

/** words that say nothing about what to find */
const STOP = new Set(('what when where which while who whom whose why how did does doing done the and for about say said says tell told was were are is that this these those with from have has had having our ours my mine you your yours they them their there here been being will would could should can may might any all some also into just like then than out get got its his her hers she him one two from please give show list want need know meeting meetings call calls talk talked talking mention mentioned think thought anything something everything really very much many more most other others same such only own over under again further once ' +
  'did not yes went going goes gone felt feel').split(' '))
export const wordsOf = (q: string) => [...new Set(q.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2 && !STOP.has(w)))]

/**
 * A name or title in the question narrows the search only when every other word asked about that the meetings hold
 * is in the narrowed meetings too. Read wrongly (a call's "Meeting host" label saved as an attendee, a meeting titled
 * just "Meeting" in "in some meeting"), it then can't hide the meeting with the answer, in any language: it checks the
 * words, not a list of them. said: the names or titles that matched, whose own words don't count.
 */
export function narrows(library: Pick<Library, 'wordHits'>, said: string[], rest: string, ids: string[]): boolean {
  const own = new Set(said.flatMap(wordsOf))
  return wordsOf(rest).filter((w) => !own.has(w)).every((w) => !library.wordHits([w], undefined, 1).length || library.wordHits([w], ids, 1).length > 0)
}

export function retrievalSearch(library: Library) {
  return {
    filters: parseFilters,
    narrows: (said: string[], rest: string, ids: string[]) => narrows(library, said, rest, ids),
    ranked(words: string[], ids?: string[], limit = 300) {
      const at = new Map<number, number>()
      library.wordHits(words, ids, limit, at)
      return at
    },
  }
}

type Deps = { search?: AskThread; store: Pick<Store, 'meeting' | 'notes'>; library: Library; indexer: Pick<Indexer, 'ensure' | 'vectors'>; embedder: Pick<Embedder, 'query' | 'ready'> }

/**
 * What to answer from, for a question across meetings: dates and people (and a scope, say a folder) narrow the
 * meetings; then words (the transcript's search index) and meaning (the embedding model, once it is in) each rank
 * chunks, fused by reciprocal rank. A "find" question gets the best chunks; an "across" one each matching meeting's
 * notes; an "overview" one (how a meeting went) the few best meetings, each with its notes and best chunks.
 * context: the question before, so a follow-up ("and the price?") is searched for what it follows on from.
 * follow: the meetings the answer before used, searched instead of all when the question narrows nothing itself.
 */
export async function retrieve(d: Deps, question: string, o: { now: number; scope?: string[]; context?: string; follow?: string[] }): Promise<Retrieved> {
  let meetings = d.library.finished(!!o.scope)
  if (o.scope) { const s = new Set(o.scope); meetings = meetings.filter((m) => s.has(m.id)) }
  const people = new Map(d.library.people().map((p) => [p.meetingId, p.people]))
  const whoOf = (m: typeof meetings[number]) => new Set([...m.attendees, ...(people.get(m.id) ?? [])])
  const search = d.search ?? retrievalSearch(d.library)
  const filters = await search.filters(question, { now: o.now, names: [...new Set(meetings.flatMap((m) => [...whoOf(m)]))] })
  if (filters.from !== undefined) meetings = meetings.filter((m) => m.startedAt >= filters.from! && m.startedAt < filters.to!)
  if (filters.people.length) {
    // all the people named; any of them when no meeting has them all
    const all = meetings.filter((m) => filters.people.every((p) => whoOf(m).has(p)))
    const theirs = all.length ? all : meetings.filter((m) => filters.people.some((p) => whoOf(m).has(p)))
    if (await search.narrows(filters.people, filters.rest, theirs.map(m => m.id))) meetings = theirs
    else filters.people = []
  }
  // "how did you think it went?" is about the meeting just discussed, unless its words are found only elsewhere (a new subject)
  let followed = false
  if (!o.scope && filters.from === undefined && !filters.people.length && o.follow?.length) {
    const before = new Set(o.follow)
    const kept = meetings.filter((m) => before.has(m.id))
    const hits = d.library.chunks([...(await search.ranked(wordsOf(filters.rest), undefined, EACH)).keys()]).map((c) => c.meetingId)
    if (kept.length && (!hits.length || hits.some((id) => before.has(id)))) { meetings = kept; followed = true }
  }
  const narrowed = !!o.scope || filters.from !== undefined || filters.people.length > 0 || followed
  const ids = meetings.map((m) => m.id)
  const byId = new Map(meetings.map((m) => [m.id, m]))
  let kind = questionKind(question, filters)
  // how "it" went needs to know which meeting: with nothing narrowing them, search like any question
  if (kind === 'overview' && !narrowed) kind = 'find'
  if (!meetings.length) return { kind, filters, items: [] }
  await d.indexer.ensure(ids)

  const lineAt = await search.ranked(wordsOf(filters.rest), narrowed ? ids : undefined)
  const words = [...lineAt.keys()].slice(0, EACH)
  const q = d.embedder.ready() ? await d.embedder.query(o.context ? `${o.context}\n${question}` : question) : undefined
  const near = q ? d.indexer.vectors().top(q, EACH, narrowed ? new Set(ids) : undefined) : []
  let ranked = d.library.chunks(fuse([words, near])).filter((c) => byId.has(c.meetingId))
  // questions about a speaker: their own words first
  if (filters.people.length) ranked = [...ranked.filter((c) => c.speakers.some((s) => filters.people.includes(s))), ...ranked.filter((c) => !c.speakers.some((s) => filters.people.includes(s)))]
  // narrowed to a few meetings and nothing matched the words: what was said in them
  if (!ranked.length && narrowed) ranked = ids.slice(0, FIND_CHUNKS).flatMap((id) => d.library.chunksOf(id)).slice(0, FIND_CHUNKS)

  const spelled = (meetingId: string, text: string) => { const m = d.store.meeting(meetingId); return m ? respell(text, meetingWords(m)) : text }
  const chunkItem = (c: typeof ranked[number]): Item => {
    const m = byId.get(c.meetingId)!
    // a piece of the notes or the summary has no place in the recording: it is cited as the meeting's notes
    if (c.kind !== 'transcript') return { meetingId: c.meetingId, title: m.title, startedAt: m.startedAt, atMs: null, text: spelled(c.meetingId, c.text) }
    // the line its words were found on, else where it starts
    return { meetingId: c.meetingId, title: m.title, startedAt: m.startedAt, atMs: lineAt.get(c.id) ?? c.startMs, text: spelled(c.meetingId, c.text), transcriptRange: { startMs: c.startMs, endMs: c.endMs } }
  }
  const notesOf = (id: string) => { const n = d.store.notes(id); return (n.enhanced?.trim() || n.mine.trim()).replace(/<\/?mine>/g, '') }
  if (kind === 'overview') {
    // a judgement of the whole meeting: its notes say what it came to, its best chunks how it was said
    const order = [...new Set([...ranked.map((c) => c.meetingId), ...ids])].slice(0, OVERVIEW_MEETINGS)
    const items = order.flatMap((id): Item[] => {
      const m = byId.get(id)!, notes = notesOf(id)
      // its notes are given whole above: of its chunks, only the transcript's
      const best = ranked.filter((c) => c.meetingId === id && c.kind === 'transcript')
      const chunks = [...best, ...d.library.chunksOf(id).filter((c) => !best.some((b) => b.id === c.id))].slice(0, OVERVIEW_CHUNKS)
      return [...(notes ? [{ meetingId: id, title: m.title, startedAt: m.startedAt, atMs: null, text: spelled(id, notes) }] : []), ...chunks.map(chunkItem)]
    })
    return { kind, filters, items }
  }
  if (kind === 'find') {
    // pieces of notes and summaries help, but most places go to what was said
    let notesLeft = FIND_NOTES
    const items = ranked.filter((c) => c.kind === 'transcript' || notesLeft-- > 0).slice(0, FIND_CHUNKS).map(chunkItem)
    // A prepared note can have typed context before it has any transcript to index.
    if (o.scope) for (const m of meetings) {
      if (items.some(i => i.meetingId === m.id)) continue
      const notes = d.store.notes(m.id)
      const text = notes.enhanced?.trim() || notes.mine.trim()
      if (text) items.push({ meetingId: m.id, title: m.title, startedAt: m.startedAt, atMs: null, text: spelled(m.id, text) })
    }
    return { kind, filters, items: items.slice(0, FIND_CHUNKS) }
  }

  // across: dated or narrowed, every matching meeting newest first; otherwise the best matches, or the latest
  const order = narrowed ? ids.slice(0, ACROSS_MEETINGS)
    : [...new Set(ranked.map((c) => c.meetingId))].concat(ids).filter((id, i, a) => a.indexOf(id) === i).slice(0, UNDATED_MEETINGS)
  if (!narrowed && !words.length) order.splice(0, order.length, ...ids.slice(0, UNDATED_MEETINGS))
  const items = order.map((id): Item => {
    const m = byId.get(id)!
    const notes = notesOf(id)
    if (notes) return { meetingId: id, title: m.title, startedAt: m.startedAt, atMs: null, text: spelled(id, notes) }
    // no notes yet: its best chunk
    const c = ranked.find((x) => x.meetingId === id) ?? d.library.chunksOf(id)[0]
    return c ? chunkItem(c) : { meetingId: id, title: m.title, startedAt: m.startedAt, atMs: null, text: '' }
  }).filter((i) => i.text)
  return { kind, filters, items }
}
