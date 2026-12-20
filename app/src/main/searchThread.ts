import { join } from 'node:path'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import { meetingListTime } from '../shared/dates'
import { searchPersonKey } from '../shared/searchPeople'
import { PALETTE_MEETINGS, SEARCH_FILTER_LIMIT, shortTitleQuery, type SearchOptions } from '../shared/searchQuery'
import type { MeetingSearch, Person, SearchResult } from '../shared/types'
import { Store, type SearchHit } from './store'
import { askSearch, type AskThread } from './library/agentTools'
import { Library } from './library/store'
import { searchPeopleIndex } from './people'

export function validPeople(store: Store, people: unknown): people is Person[] | undefined {
  if (people === undefined) return true
  if (!Array.isArray(people) || people.length > SEARCH_FILTER_LIMIT || people.some(p =>
    !p || typeof p.name !== 'string' || !(p.email === null || typeof p.email === 'string'))) return false
  if (!people.length) return true
  const known = new Set([...searchPeopleIndex(store.db).meetingCounts.keys()].map(searchPersonKey))
  return people.every(p => known.has(searchPersonKey(p)))
}

export function resultCards(store: Store, folder?: string, hits?: SearchHit[]): SearchResult[] {
  if (hits && !hits.length) return []
  const cards = store.meetingCards({ limit: hits?.length ?? 3, folder, ids: hits?.map(h => h.meetingId) })
  const byId = new Map(cards.map(c => [c.id, c]))
  return (hits ?? cards.map(c => ({ meetingId: c.id, parts: [], confident: false, snippetField: undefined }))).flatMap(hit => {
    const card = byId.get(hit.meetingId)
    if (!card) return []
    return [{ meetingId: card.id, title: card.title, startedAt: meetingListTime(card), attendees: card.attendees,
      folder: card.folders?.find(f => f.id === folder) ?? card.folders?.[0], folders: card.folders,
      preview: card.gist ?? card.preview, parts: hit.parts, confident: hit.confident, snippetField: hit.snippetField }]
  })
}

/** ⌘K's meetings: what was typed, in this folder, with these people (unchecked, from the window) */
export function paletteSearch(store: Store, q: string, folder: string | undefined, people: unknown, locale: SearchOptions): SearchResult[] {
  if (!validPeople(store, people)) return []
  const hits = shortTitleQuery(q) ? store.searchPage(q, PALETTE_MEETINGS, folder, { ...locale, people, field: 'title' }).hits
    : q.trim() || people?.length ? store.search(q, PALETTE_MEETINGS, folder, { ...locale, people }) : undefined
  return resultCards(store, folder, hits)
}

/** words worth a meaning search: not a short title being typed, not one or two letters */
const meaningful = (q: string) => q.trim().length >= 3 && !shortTitleQuery(q)

/** what search by meaning reads of a search: the words left once people and dates are taken out, and the meetings in scope (null: all) */
export type MeaningPlan = { text: string; within: string[] | null }

/**
 * A search read the way the words' search reads it (Store.parseSearch): people and dates typed, with the filters
 * chosen, give the meetings search by meaning looks at, and the words left are what it reads. undefined: nothing to
 * search by meaning (only a title, only people or dates, a word being typed, people the library doesn't know).
 * Reads every attendee, so it runs on the search thread.
 */
export function meaningPlan(store: Store, text: string, options: Omit<MeetingSearch, 'text'>, folder: string | undefined, locale: SearchOptions): MeaningPlan | undefined {
  if (options.field === 'title' || !meaningful(text) || !validPeople(store, options.people)) return undefined
  const parsed = store.parseSearch(text, { ...locale, ...options })
  if (!meaningful(parsed.text)) return undefined
  const folders = options.folders?.length ? options.folders : folder ? [folder] : []
  const scoped = { ...options, people: parsed.people, date: parsed.date }
  // only folders: searchMatches finds nothing with no words, people or dates, so the folders' own lists
  const within = scoped.people.length || scoped.companies?.length || scoped.date ? store.searchMatches('', { ...locale, ...scoped }, folder).map((m) => m.meetingId)
    : folders.length ? folders.flatMap((f) => store.folderMeetingIds(f)) : null
  return { text: parsed.text, within }
}

function searches(store: Store) {
  return {
    palette: (q: string, folder: string | undefined, people: unknown, locale: SearchOptions) => paletteSearch(store, q, folder, people, locale),
    meaningPlan: (text: string, options: Omit<MeetingSearch, 'text'>, folder: string | undefined, locale: SearchOptions) => meaningPlan(store, text, options, folder, locale),
    ...askSearch({ store, library: new Library(store.db) }),
  }
}
type Searches = ReturnType<typeof searches>
type Request = { id: number; name: keyof Searches; args: Parameters<Searches[keyof Searches]> }
type Answer = { id: number; results?: unknown; error?: string }

const spawnSearch = (file: string) => new Worker(join(__dirname, 'search.js'), { workerData: { search: file } })

/** One read-only connection per thread. A long transcript search mustn't queue ahead of typing in the palette. */
function reader(spawn: () => Worker) {
  let worker: Worker | undefined, last = 0
  const waiting = new Map<number, { resolve(results: unknown): void; reject(e: Error): void }>()
  return <K extends keyof Searches>(name: K) => (...args: Parameters<Searches[K]>) => new Promise<ReturnType<Searches[K]>>((resolve, reject) => {
    if (!worker) {
      const w = worker = spawn()
      w.on('message', ({ id, results, error }: Answer) => {
        const asked = waiting.get(id)
        waiting.delete(id)
        if (error !== undefined) asked?.reject(new Error(error)); else asked?.resolve(results)
      })
      w.on('error', e => console.error('search thread failed', e))
      // what waited on a stopped thread fails (the window offers Try again); the next search starts another
      w.on('exit', () => { if (worker === w) worker = undefined; for (const asked of waiting.values()) asked.reject(new Error('search thread stopped')); waiting.clear() })
      w.unref()
    }
    waiting.set(++last, { resolve, reject })
    worker.postMessage({ id: last, name, args } satisfies Request)
  })
}

/** ⌘K's words search, and what search by meaning reads of a search (plan), on one thread */
export function searchThread(file: string, spawn = () => spawnSearch(file)) {
  const read = reader(spawn)
  return Object.assign(read('palette'), { plan: read('meaningPlan') })
}

export function askThread(file: string): AskThread {
  const read = reader(() => spawnSearch(file))
  return { initial: read('initial'), words: read('words'), filters: read('filters'), narrows: read('narrows'), ranked: read('ranked') }
}

if (!isMainThread && workerData?.search) {
  const read = searches(new Store(workerData.search, { readOnly: true }))
  parentPort!.on('message', ({ id, name, args }: Request) => {
    try { parentPort!.postMessage({ id, results: Reflect.apply(read[name], read, args) } satisfies Answer) }
    catch (e) { parentPort!.postMessage({ id, error: String(e) } satisfies Answer) }
  })
}
