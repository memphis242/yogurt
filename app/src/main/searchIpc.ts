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
import type { SearchResult } from '../shared/types'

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

/** the meaning search, never failing the words' search, and only meetings that are there and not in the trash */
async function nearBy(store: Store, meaning: MeaningSearch, q: string, o: Parameters<MeaningSearch>[1]): Promise<MeaningHit[]> {
  const hits = await meaning(q, o).catch((e: unknown) => { console.error('search by meaning failed', e); return [] })
  return hits.filter((h) => { const m = store.meeting(h.meetingId); return !!m && m.trashedAt == null })
}

/** meetings the filters allow, for the meaning search; undefined: no filter, every meeting */
function scopeOf(store: Store, options: Omit<MeetingSearch, 'text'> & { people?: MeetingSearch['people'] }, folder?: string): Set<string> | undefined {
  const folders = options.folders?.length ? options.folders : folder ? [folder] : []
  if (!options.people?.length && !options.companies?.length && !options.date) {
    // only folders: searchMatches finds nothing with no words, people or dates, so the folders' own lists
    return folders.length ? new Set(folders.flatMap((f) => store.folderMeetingIds(f))) : undefined
  }
  return new Set(store.searchMatches('', { ...searchLocale(), ...options }, folder).map((m) => m.meetingId))
}

/**
 * thread: where ⌘K's search runs (index.ts); without one (tests), here.
 * meaning: the embedding model's search. With it, ⌘K and the search page find meetings by what they are about as
 * well as by their words: the two rankings are fused by meeting (a meeting found both ways comes first), and a
 * search by meaning that finds nothing close leaves the words' results as they are.
 */
export function hookSearch(store: Store, thread?: ReturnType<typeof searchThread>, meaning?: MeaningSearch) {
  ipcMain.handle('search:people', () => store.searchPeople())
  ipcMain.handle('search:companies', () => searchPeopleIndex(store.db).companies)
  ipcMain.handle('search:people-with-counts', () =>
    Array.from(searchPeopleIndex(store.db).meetingCounts, ([person, count]) => ({ ...person, count })))
  ipcMain.handle('search:query', async (_e, q: unknown, folder: unknown, people: unknown) => {
    if (typeof q !== 'string' || folder !== undefined && !isId(folder)) return []
    const query = q.slice(0, 200)
    if (isFake() && process.env.YOGURT_FAKE_SEARCH_SLOW === '1' && query.trim().length <= 4) await new Promise(r => setTimeout(r, 1000))
    const byWords = thread ? thread(query, folder, people, searchLocale()) : Promise.resolve(paletteSearch(store, query, folder, people, searchLocale()))
    if (!meaning || !meaningful(query) || !validPeople(store, people)) return byWords
    const within = scopeOf(store, { people: people as MeetingSearch['people'] }, folder)
    const [cards, near] = await Promise.all([byWords, nearBy(store, meaning, query, { within, limit: PALETTE_MEETINGS })])
    return mergeCards(store, folder, cards, near, PALETTE_MEETINGS)
  })
  ipcMain.handle('search:page', async (_e, request: unknown) => {
    if (!validRequest(store, request)) return { results: [], total: 0 }
    const { text, folders, people, date, companies, field, newest, offset } = request
    // by meaning too, unless only titles are searched or nothing was typed
    if (meaning && meaningful(text) && field !== 'title') {
      const options = { ...searchLocale(), people, date, folders, companies, field, newest }
      const matches = store.searchMatches(text, options)
      const near = (await nearBy(store, meaning, text, { within: scopeOf(store, { people, date, folders, companies }) }))
        // asked for one kind of text: meaning found in another kind does not count
        .filter((h) => !field || meaningSnippet(h.chunk).field === field)
      const byId = new Map(matches.map((m) => [m.meetingId, m]))
      const nearOf = new Map(near.map((h) => [h.meetingId, h]))
      let order = fuseMeetings([matches.map((m) => m.meetingId), near.map((h) => h.meetingId)])
      if (newest) {
        const at = (id: string) => store.meeting(id)?.startedAt ?? 0
        order = [...order].sort((a, b) => at(b) - at(a))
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
  if (!near.length) return cards
  const byId = new Map(cards.map((c) => [c.meetingId, c]))
  const extra = near.filter((h) => !byId.has(h.meetingId))
  for (const c of resultCards(store, folder, extra.map(meaningHit))) byId.set(c.meetingId, c)
  // a sure match of the words (all of them in the title, the people or the text) keeps its place at the top
  const sure = cards.filter((c) => c.confident).map((c) => c.meetingId)
  const rest = fuseMeetings([cards.filter((c) => !c.confident).map((c) => c.meetingId), near.map((h) => h.meetingId)]).filter((id) => !sure.includes(id))
  return [...sure, ...rest].flatMap((id) => byId.get(id) ?? []).slice(0, limit)
}
