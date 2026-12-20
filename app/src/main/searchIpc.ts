import { app, ipcMain } from 'electron'
import { SEARCH_FILTER_LIMIT, SEARCH_PAGE_SIZE } from '../shared/searchQuery'
import type { MeetingSearch } from '../shared/types'
import { language as uiLanguage } from '../shared/i18n'
import { isId } from './ipcArgs'
import { isFake } from './paths'
import type { Store } from './store'
import { searchPeopleIndex } from './people'
import { meaningPlan, paletteSearch, resultCards, validPeople, type MeaningPlan, type searchThread } from './searchThread'
import { fuseMeetings, meaningSnippet, type MeaningHit, type MeaningSearch } from './library/meaning'
import type { SearchHit } from './store'
import { PALETTE_MEETINGS } from '../shared/searchQuery'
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

/** how long ⌘K waits for meetings found by meaning (the words' results never wait longer): past it, the words alone */
export const PALETTE_MEANING_MS = 400
/** and the search page, which is asked for once rather than at every key */
export const PAGE_MEANING_MS = 3000
/** a failure or a timeout of search by meaning is written to main.log once in this long (with how many there were meanwhile) */
const REPORT_LOG_MS = 60_000
/** how long a failure or a timeout is shown as the reason results are words only, unless a search works meanwhile */
const FAILURE_SHOWN_MS = 5 * 60_000
const SLOW_SHOWN_MS = 60_000
/** the search page's later pages come from the order its first page found, for this long */
const PAGE_ORDER_MS = 60_000

/**
 * Search by meaning as the app has it (index.ts): the search itself, whether its model is in (ready), why it is not
 * searching every meeting when it is not (status: meetings still being read, the index job failing), and where a
 * failure's details are (logPath).
 */
export type MeaningWiring = { search: MeaningSearch; ready: () => boolean; status: () => MeaningSearchStatus; logPath: string }

const TIMED_OUT = Symbol('timed out')
/** a promise's value, or TIMED_OUT once ms pass first */
function upTo<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  return Promise.race([p, new Promise<typeof TIMED_OUT>((r) => { const timer = setTimeout(() => r(TIMED_OUT), ms); void p.finally(() => clearTimeout(timer)).catch(() => {}) })])
}

/** sure matches of the words first, in their order; then the rest of the words' and the meaning's rankings, fused */
function ordered(words: Array<{ meetingId: string; confident?: boolean }>, near: MeaningHit[]): string[] {
  const sure = words.filter((w) => w.confident).map((w) => w.meetingId)
  const taken = new Set(sure)
  return [...sure, ...fuseMeetings([words.filter((w) => !w.confident).map((w) => w.meetingId), near.map((h) => h.meetingId)]).filter((id) => !taken.has(id))]
}

/** lines for main.log, at most one in REPORT_LOG_MS, counting the ones left out */
function rateLimited(write: (text: string, e?: unknown) => void) {
  let at = 0, left = 0
  return (text: string, e?: unknown) => {
    const now = Date.now()
    if (now - at < REPORT_LOG_MS) { left++; return }
    write(`${text}${left ? ` (and ${left} more times since the last report)` : ''}`, e)
    at = now; left = 0
  }
}

/**
 * thread: where ⌘K's search and the reading of a search for meaning run (index.ts); without one (tests), here.
 * meaning: the embedding model's search. With it, ⌘K and the search page find meetings by what they are about as
 * well as by their words. The text is read once: people and dates it names filter both searches, and only the words
 * left are searched by meaning. A sure match of the words comes first; the rest of both rankings are fused by meeting
 * (a meeting found both ways comes before one found one way). The words' results never wait on the meaning search
 * beyond a short time, and a meaning search that fails, is too slow or finds nothing close leaves them as they are.
 */
export function hookSearch(store: Store, thread?: ReturnType<typeof searchThread>, meaning?: MeaningWiring) {
  let failure: { error: string; at: number } | undefined
  let slowAt: number | undefined
  const logFailure = rateLimited((text, e) => console.error(text, e))
  const logSlow = rateLimited((text) => console.warn(text))
  /** the meaning search, never failing the words' search, and only meetings that are there and not in the trash */
  const nearBy = async (m: MeaningWiring, plan: MeaningPlan, o: Omit<Parameters<MeaningSearch>[1] & {}, 'within'>, ms: number): Promise<MeaningHit[]> => {
    const asked = m.search(plan.text, { ...o, within: plan.within ? new Set(plan.within) : undefined })
      .then((hits) => { failure = undefined; slowAt = undefined; return hits })
      .catch((e: unknown) => { failure = { error: e instanceof Error ? e.message : String(e), at: Date.now() }; logFailure('search by meaning failed, so results are by words only', e); return [] as MeaningHit[] })
    const got = await upTo(asked, ms)
    if (got === TIMED_OUT) {
      slowAt = Date.now()
      logSlow(`search by meaning took over ${ms} ms, so results are by words only (the search engine is busy or starting)`)
      return []
    }
    return got.filter((h) => { const x = store.meeting(h.meetingId); return !!x && x.trashedAt == null })
  }
  /** what the meaning search reads of a search, on the search thread; undefined: nothing to search by meaning */
  const plan = async (text: string, options: Omit<MeetingSearch, 'text'>, folder?: string): Promise<MeaningPlan | undefined> => {
    if (!meaning?.ready()) return undefined
    try { return await (thread ? thread.plan(text, options, folder, searchLocale()) : meaningPlan(store, text, options, folder, searchLocale())) }
    catch (e) { logFailure('reading a search for search by meaning failed, so results are by words only', e); return undefined }
  }
  /** the search page's order, from its first page, for the pages after it */
  let pageOrder: { key: string; at: number; order: string[]; byId: Map<string, () => SearchHit>; nearOf: Map<string, MeaningHit> } | undefined

  ipcMain.handle('search:people', () => store.searchPeople())
  ipcMain.handle('search:companies', () => searchPeopleIndex(store.db).companies)
  ipcMain.handle('search:people-with-counts', () =>
    Array.from(searchPeopleIndex(store.db).meetingCounts, ([person, count]) => ({ ...person, count })))
  ipcMain.handle('search:meaning-status', (): MeaningSearchStatus => {
    if (!meaning) return { state: 'off' }
    const now = meaning.status()
    if (now.state === 'no-model' || now.state === 'failed') return now
    if (failure && Date.now() - failure.at <= FAILURE_SHOWN_MS) return { state: 'failed', error: failure.error, logPath: meaning.logPath }
    if (slowAt && Date.now() - slowAt <= SLOW_SHOWN_MS) return { state: 'slow' }
    return now
  })
  ipcMain.handle('search:query', async (_e, q: unknown, folder: unknown, people: unknown) => {
    if (typeof q !== 'string' || folder !== undefined && !isId(folder)) return []
    const query = q.slice(0, 200)
    if (isFake() && process.env.YOGURT_FAKE_SEARCH_SLOW === '1' && query.trim().length <= 4) await new Promise(r => setTimeout(r, 1000))
    const byWords = thread ? thread(query, folder, people, searchLocale()) : Promise.resolve(paletteSearch(store, query, folder, people, searchLocale()))
    if (!meaning?.ready()) return byWords
    // the reading of the search and both searches at once; the words' cards are never held up by more than a short
    // wait for the meaning search
    const near = plan(query, { people: people as MeetingSearch['people'] }, folder)
      .then((p) => (p ? nearBy(meaning, p, { limit: PALETTE_MEETINGS, palette: true }, PALETTE_MEANING_MS) : []))
    const cards = await byWords
    const found = await near
    return found.length ? mergeCards(store, folder, cards, found, PALETTE_MEETINGS) : cards
  })
  ipcMain.handle('search:page', async (_e, request: unknown) => {
    if (!validRequest(store, request)) return { results: [], total: 0 }
    const { text, folders, people, date, companies, field, newest, offset } = request
    const start = offset ?? 0
    const key = JSON.stringify({ text, folders, people, date, companies, field, newest })
    // a later page: from the order the first page found, so pages neither repeat nor skip a meeting
    const kept = start > 0 && pageOrder?.key === key && Date.now() - pageOrder.at <= PAGE_ORDER_MS ? pageOrder : undefined
    const p = kept || !meaning ? undefined : await plan(text, { people, date, folders, companies, field })
    if (kept || meaning && p) {
      let o = kept
      if (!o) {
        const options = { ...searchLocale(), people, date, folders, companies, field, newest }
        const near = nearBy(meaning!, p!, field && field !== 'title' ? { kind: field } : {}, PAGE_MEANING_MS)
        const matches = store.searchMatches(text, options)
        const found = await near
        let order = ordered(matches, found)
        if (newest) {
          // the lists' own order: by when each meeting is listed as starting
          const at = store.listTimes(order)
          order = [...order].sort((a, b) => (at.get(b) ?? 0) - (at.get(a) ?? 0))
        }
        o = pageOrder = { key, at: Date.now(), order, byId: new Map(matches.map((m) => [m.meetingId, m.read])), nearOf: new Map(found.map((h) => [h.meetingId, h])) }
      }
      const { byId, nearOf } = o
      const hits = o.order.slice(start, start + SEARCH_PAGE_SIZE).flatMap((id) => { const read = byId.get(id), h = nearOf.get(id); return read ? [read()] : h ? [meaningHit(h)] : [] })
      return { results: resultCards(store, undefined, hits), total: o.order.length }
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
