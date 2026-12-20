import { app, ipcMain } from 'electron'
import { SEARCH_FILTER_LIMIT, SEARCH_PAGE_SIZE } from '../shared/searchQuery'
import type { MeetingSearch } from '../shared/types'
import { language as uiLanguage } from '../shared/i18n'
import { isId } from './ipcArgs'
import { isFake } from './paths'
import type { Store } from './store'
import { searchPeopleIndex } from './people'
import { paletteSearch, resultCards, validPeople, type searchThread } from './searchThread'
import { fuseMeetings, meaningSnippet, type MeaningHit, type MeaningSearch } from './library/meaning'
import type { SearchHit } from './store'
import { PALETTE_MEETINGS, shortTitleQuery } from '../shared/searchQuery'
import type { MeaningSearchStatus, SearchResult } from '../shared/types'

const searchLocale = () => ({ locale: app.getLocale(), language: uiLanguage() })
function validRequest(store: Store, value: unknown): value is MeetingSearch {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const r = value as Record<string, unknown>
  const date = r.date as MeetingSearch['date']
  const choices = (value: unknown, valid: (v: unknown) => boolean) => value === undefined || Array.isArray(value) && value.length <= SEARCH_FILTER_LIMIT && value.every(valid)
  return typeof r.text === 'string' && r.text.length <= 200 && r.folder === undefined && r.company === undefined
    && choices(r.folders, isId)
    && choices(r.companies, c => typeof c === 'string' && c.length <= 253 && /^[^\s@]+\.[^\s@]+$/.test(c))
    && (r.field === undefined || ['title', 'mine', 'summary', 'transcript'].some(f => f === r.field))
    && (r.newest === undefined || typeof r.newest === 'boolean')
    && (r.offset === undefined || typeof r.offset === 'number' && Number.isSafeInteger(r.offset) && r.offset >= 0)
    && (date === undefined || !!date && Number.isSafeInteger(date.start) && Number.isSafeInteger(date.end) && date.start < date.end)
    && validPeople(store, r.people)
}

/** a meeting found by meaning and not by its words: shown with the piece it was found in, never as a sure match */
const meaningHit = (h: MeaningHit): SearchHit => {
  const { field, text } = meaningSnippet(h.chunk)
  return { meetingId: h.meetingId, snippet: text, parts: [{ text, hit: false }], confident: false, snippetField: field }
}

/** words worth a meaning search: not a short title being typed, not one or two letters */
const meaningful = (q: string) => q.trim().length >= 3 && !shortTitleQuery(q)

/** how long ⌘K waits for meetings found by meaning (the words' results never wait longer): past it, the words alone */
export const PALETTE_MEANING_MS = 400
/** and the search page, which is asked for once rather than at every key */
export const PAGE_MEANING_MS = 3000
/** a failure of search by meaning is written to main.log once in this long (with how many there were meanwhile) */
const FAILURE_LOG_MS = 60_000
/** how long a failure of search by meaning is shown as the reason results are words only, unless one works meanwhile */
const FAILURE_SHOWN_MS = 5 * 60_000

/**
 * Search by meaning as the app has it (index.ts): the search itself, and why it is not searching every meeting when it
 * is not (the model not downloaded, meetings still being read). logPath: where a failure's details are.
 */
export type MeaningWiring = { search: MeaningSearch; status: () => MeaningSearchStatus; logPath: string }

/** a promise's value, or undefined once ms pass first */
function upTo<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return Promise.race([p, new Promise<undefined>((r) => { const timer = setTimeout(r, ms); void p.finally(() => clearTimeout(timer)).catch(() => {}) })])
}

/** meetings the filters allow, for the meaning search; undefined: no filter, every meeting */
function scopeOf(store: Store, options: Omit<MeetingSearch, 'text'>, folder?: string): Set<string> | undefined {
  const folders = options.folders?.length ? options.folders : folder ? [folder] : []
  if (!options.people?.length && !options.companies?.length && !options.date) {
    // only folders: searchMatches finds nothing with no words, people or dates, so the folders' own lists
    return folders.length ? new Set(folders.flatMap((f) => store.folderMeetingIds(f))) : undefined
  }
  return new Set(store.searchMatches('', { ...searchLocale(), ...options }, folder).map((m) => m.meetingId))
}

/** sure matches of the words first, in their order; then the rest of the words' and the meaning's rankings, fused */
function ordered(words: Array<{ meetingId: string; confident?: boolean }>, near: MeaningHit[]): string[] {
  const sure = words.filter((w) => w.confident).map((w) => w.meetingId)
  const taken = new Set(sure)
  return [...sure, ...fuseMeetings([words.filter((w) => !w.confident).map((w) => w.meetingId), near.map((h) => h.meetingId)]).filter((id) => !taken.has(id))]
}

/**
 * thread: where ⌘K's search runs (index.ts); without one (tests), here.
 * meaning: the embedding model's search. With it, ⌘K and the search page find meetings by what they are about as
 * well as by their words. The text is read once: people and dates it names filter both searches, and only the words
 * left are searched by meaning. A sure match of the words comes first; the rest of both rankings are fused by meeting
 * (a meeting found both ways comes before one found one way). The words' results never wait on the meaning search
 * beyond a short time, and a meaning search that fails or finds nothing close leaves them as they are.
 */
export function hookSearch(store: Store, thread?: ReturnType<typeof searchThread>, meaning?: MeaningWiring) {
  let failure: { error: string; at: number } | undefined
  let logged = 0, unlogged = 0
  const failed = (e: unknown) => {
    const now = Date.now()
    failure = { error: e instanceof Error ? e.message : String(e), at: now }
    if (now - logged < FAILURE_LOG_MS) { unlogged++; return }
    console.error(`search by meaning failed, so results are by words only${unlogged ? ` (and ${unlogged} more times since the last report)` : ''}`, e)
    logged = now; unlogged = 0
  }
  /** the meaning search, never failing the words' search, and only meetings that are there and not in the trash */
  const nearBy = async (m: MeaningWiring, q: string, o: Parameters<MeaningSearch>[1]): Promise<MeaningHit[]> => {
    try {
      const hits = await m.search(q, o)
      failure = undefined
      return hits.filter((h) => { const x = store.meeting(h.meetingId); return !!x && x.trashedAt == null })
    } catch (e) { failed(e); return [] }
  }
  /** what the meaning search reads of a search, and in which meetings; undefined: nothing to search by meaning */
  const plan = (m: MeaningWiring, text: string, options: Omit<MeetingSearch, 'text'>, folder?: string) => {
    if (options.field === 'title' || m.status().state === 'no-model') return undefined
    const parsed = store.parseSearch(text, { ...searchLocale(), ...options })
    if (!meaningful(parsed.text)) return undefined
    return { text: parsed.text, within: scopeOf(store, { ...options, people: parsed.people, date: parsed.date }, folder) }
  }

  ipcMain.handle('search:people', () => store.searchPeople())
  ipcMain.handle('search:companies', () => searchPeopleIndex(store.db).companies)
  ipcMain.handle('search:people-with-counts', () =>
    Array.from(searchPeopleIndex(store.db).meetingCounts, ([person, count]) => ({ ...person, count })))
  ipcMain.handle('search:meaning-status', (): MeaningSearchStatus => {
    if (!meaning) return { state: 'off' }
    const now = meaning.status()
    if (now.state === 'no-model' || !failure || Date.now() - failure.at > FAILURE_SHOWN_MS) return now
    return { state: 'failed', error: failure.error, logPath: meaning.logPath }
  })
  ipcMain.handle('search:query', async (_e, q: unknown, folder: unknown, people: unknown) => {
    if (typeof q !== 'string' || folder !== undefined && !isId(folder)) return []
    const query = q.slice(0, 200)
    if (isFake() && process.env.YOGURT_FAKE_SEARCH_SLOW === '1' && query.trim().length <= 4) await new Promise(r => setTimeout(r, 1000))
    const byWords = thread ? thread(query, folder, people, searchLocale()) : Promise.resolve(paletteSearch(store, query, folder, people, searchLocale()))
    if (!meaning || !validPeople(store, people)) return byWords
    const p = plan(meaning, query, { people }, folder)
    if (!p) return byWords
    // both at once; the words' cards are never held up by more than a short wait for the meaning search
    const near = upTo(nearBy(meaning, p.text, { within: p.within, limit: PALETTE_MEETINGS, palette: true }), PALETTE_MEANING_MS)
    const cards = await byWords
    const found = await near
    return found?.length ? mergeCards(store, folder, cards, found, PALETTE_MEETINGS) : cards
  })
  ipcMain.handle('search:page', async (_e, request: unknown) => {
    if (!validRequest(store, request)) return { results: [], total: 0 }
    const { text, folders, people, date, companies, field, newest, offset } = request
    const p = meaning && meaningful(text) ? plan(meaning, text, { people, date, folders, companies, field }) : undefined
    if (meaning && p) {
      const options = { ...searchLocale(), people, date, folders, companies, field, newest }
      const near = upTo(nearBy(meaning, p.text, { within: p.within, ...(field && field !== 'title' ? { kind: field } : {}) }), PAGE_MEANING_MS)
      const matches = store.searchMatches(text, options)
      const found = (await near) ?? []
      const byId = new Map(matches.map((m) => [m.meetingId, m]))
      const nearOf = new Map(found.map((h) => [h.meetingId, h]))
      let order = ordered(matches, found)
      if (newest) {
        // the lists' own order: by when each meeting is listed as starting
        const at = store.listTimes(order)
        order = [...order].sort((a, b) => (at.get(b) ?? 0) - (at.get(a) ?? 0))
      }
      const start = offset ?? 0
      const hits = order.slice(start, start + SEARCH_PAGE_SIZE).map((id) => byId.get(id)?.read() ?? meaningHit(nearOf.get(id)!))
      return { results: resultCards(store, undefined, hits), total: order.length }
    }
    const { hits, total } = store.searchPage(text, SEARCH_PAGE_SIZE, undefined, { ...searchLocale(), people, date, folders, companies, field, newest, offset }, true)
    return { results: resultCards(store, undefined, hits), total }
  })
}

/** ⌘K: the words' cards and the meetings found by meaning, fused; a meeting found only by meaning gets its card here */
function mergeCards(store: Store, folder: string | undefined, cards: SearchResult[], near: MeaningHit[], limit: number): SearchResult[] {
  const byId = new Map(cards.map((c) => [c.meetingId, c]))
  const extra = near.filter((h) => !byId.has(h.meetingId))
  for (const c of resultCards(store, folder, extra.map(meaningHit))) byId.set(c.meetingId, c)
  return ordered(cards, near).flatMap((id) => byId.get(id) ?? []).slice(0, limit)
}
