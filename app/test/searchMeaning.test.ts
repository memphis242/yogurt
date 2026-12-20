import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { openStore, type Store } from '../src/main/store'
import { hookSearch } from '../src/main/searchIpc'
import type { MeaningHit, MeaningSearch } from '../src/main/library/meaning'
import type { MeaningSearchStatus } from '../src/shared/types'
import type { LibraryChunk } from '../src/main/library/store'

const handlers = new Map<string, (...args: unknown[]) => unknown>()
vi.mock('electron', () => ({ default: {}, app: { getLocale: () => 'en-US' },
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler) },
}))
const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!({}, ...args) as Promise<any>
let store: Store
let near: MeaningHit[]
let asked: Array<{ q: string; within?: Set<string> }>
let status: MeaningSearchStatus
const meaning: MeaningSearch = async (q, o = {}) => {
  asked.push({ q, within: o.within })
  return near.filter((h) => (!o.within || o.within.has(h.meetingId)) && (!o.kind || h.chunk.kind === o.kind)).slice(0, o.limit ?? 50)
}
const wire = (search: MeaningSearch) => ({ search, ready: () => status.state !== 'no-model', status: () => status, logPath: '/profile/logs/main.log' })
const make = (title: string, startedAt: number, said?: string, attendees: Array<{ name: string; email: string | null }> = []) => {
  const m = store.createMeeting({ title, startedAt, endedAt: startedAt + 1, eventId: null, app: null, state: 'done', attendees })
  if (said) store.addSegments([{ meetingId: m.id, track: 'them', startMs: 0, endMs: 1000, text: said, speaker: null }])
  return m
}
const hit = (meetingId: string, kind: LibraryChunk['kind'] = 'transcript', text = 'we talked about spending on trips', score = 0.8): MeaningHit =>
  ({ meetingId, score, chunk: { id: 1, meetingId, startMs: 0, endMs: 1000, text, speakers: [], kind } })

beforeEach(() => { store = openStore(':memory:'); near = []; asked = []; status = { state: 'ready' }; hookSearch(store, undefined, wire(meaning)) })
afterEach(() => { store.close(); vi.restoreAllMocks() })

it('⌘K: a sure match of the words stays first, and a meeting found only by meaning gets a card with its passage', async () => {
  const words = make('Travel budget', 1, 'travel budget for next year')
  const other = make('Offsite', 2)
  near = [hit(other.id), hit(words.id)]
  const got = await call('search:query', 'travel budget')
  expect(got.map((c: { meetingId: string }) => c.meetingId)).toEqual([words.id, other.id])
  expect(got[1]).toMatchObject({ meetingId: other.id, title: 'Offsite' })
  expect(asked).toEqual([{ q: 'travel budget', within: undefined }])
})

it('⌘K: no meaning search for a short or title-like query, and a failing one leaves the words as they are', async () => {
  const words = make('Travel budget', 1, 'travel budget')
  near = [hit(make('Offsite', 2).id)]
  await call('search:query', 'tr')
  expect(asked).toEqual([])
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  hookSearch(store, undefined, wire(async () => { throw new Error('engine gone') }))
  expect((await call('search:query', 'travel budget')).map((c: { meetingId: string }) => c.meetingId)).toEqual([words.id])
  expect(errors).toHaveBeenCalledTimes(1)
  // what the window shows: results are by words only, why, and where the details are
  expect(await call('search:meaning-status')).toEqual({ state: 'failed', error: 'engine gone', logPath: '/profile/logs/main.log' })
  // failing at every key is written to the log once, not every time
  await call('search:query', 'travel budgets')
  expect(errors).toHaveBeenCalledTimes(1)
})

it('⌘K: meaning stays in the folder searched', async () => {
  const folder = store.createFolder('Sample folder', { color: 'teal', icon: 'folder' })
  const inside = make('Planning', 1)
  const outside = make('Offsite', 2)
  store.addToFolder(folder.id, inside.id)
  near = [hit(outside.id), hit(inside.id)]
  expect((await call('search:query', 'spending on trips', folder.id)).map((c: { meetingId: string }) => c.meetingId)).toEqual([inside.id])
  expect([...asked[0].within!]).toEqual([inside.id])
})

it('search page: words and meaning fused, counted, paged, newest first, and one kind of text only when asked', async () => {
  const a = make('Travel budget', 1, 'travel budget')
  const b = make('Offsite', 3)
  const c = make('Planning', 2)
  near = [hit(b.id, 'summary', 'Summary:\nTravel is flat.'), hit(c.id), hit(a.id)]
  const page = await call('search:page', { text: 'travel budget' })
  expect(page.total).toBe(3)
  expect(page.results[0].meetingId).toBe(a.id)
  expect(page.results.find((r: { meetingId: string }) => r.meetingId === b.id).snippetField).toBe('summary')
  expect((await call('search:page', { text: 'travel budget', newest: true })).results.map((r: { meetingId: string }) => r.meetingId)).toEqual([b.id, c.id, a.id])
  expect((await call('search:page', { text: 'travel budget', offset: 2 })).results).toHaveLength(1)
  const summaries = await call('search:page', { text: 'travel budget', field: 'summary' })
  expect(summaries.results.map((r: { meetingId: string }) => r.meetingId)).toEqual([b.id])
  asked = []
  await call('search:page', { text: 'travel budget', field: 'title' })
  expect(asked).toEqual([])
})

it('search page: a folder alone scopes meaning, and a meeting in the trash never comes up by meaning', async () => {
  const folder = store.createFolder('Sample folder', { color: 'teal', icon: 'folder' })
  const inside = make('Planning', 1)
  const outside = make('Offsite', 2)
  const trashed = make('Old offsite', 3)
  store.addToFolder(folder.id, inside.id)
  store.trashMeeting(trashed.id)
  near = [hit(outside.id), hit(inside.id), hit(trashed.id)]
  expect((await call('search:page', { text: 'spending on trips', folders: [folder.id] })).results.map((r: { meetingId: string }) => r.meetingId)).toEqual([inside.id])
  const all = await call('search:page', { text: 'spending on trips' })
  expect(all.results.map((r: { meetingId: string }) => r.meetingId)).toEqual([outside.id, inside.id])
  expect(all.total).toBe(2)
  expect((await call('search:query', 'spending on trips')).map((c: { meetingId: string }) => c.meetingId)).toEqual([outside.id, inside.id])
})

it('people and dates typed into the query scope the meaning search too, and only the words left are searched by meaning', async () => {
  const day = new Date(); day.setDate(day.getDate() - 1); day.setHours(12, 0, 0, 0)
  const dana = { name: 'Dana Whitfield', email: 'dana@example.com' }
  const hers = make('Planning', day.getTime(), undefined, [dana])
  const old = make('Planning again', day.getTime() - 30 * 86_400_000, undefined, [dana])
  const other = make('Offsite', day.getTime())
  near = [hit(other.id), hit(old.id), hit(hers.id)]
  const got = await call('search:query', 'spending on trips with Dana Whitfield yesterday')
  expect(got.map((c: { meetingId: string }) => c.meetingId)).toEqual([hers.id])
  expect(asked).toHaveLength(1)
  expect(asked[0].q).not.toMatch(/dana|whitfield|yesterday/i)
  expect(asked[0].q).toMatch(/spending on trips/)
  expect([...asked[0].within!]).toEqual([hers.id])
  // the search page reads it the same way
  asked = []
  expect((await call('search:page', { text: 'spending on trips with Dana Whitfield yesterday' })).results.map((r: { meetingId: string }) => r.meetingId)).toEqual([hers.id])
  expect([...asked[0].within!]).toEqual([hers.id])
  // nothing left once the date is taken out: no meaning search at all
  asked = []
  await call('search:query', 'yesterday')
  expect(asked).toEqual([])
})

it('a meaning search that hangs never holds up the words: ⌘K answers with them', async () => {
  const words = make('Travel budget', 1, 'travel budget')
  hookSearch(store, undefined, wire(() => new Promise<never>(() => {})))
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const started = Date.now()
  expect((await call('search:query', 'travel budget')).map((c: { meetingId: string }) => c.meetingId)).toEqual([words.id])
  expect(Date.now() - started).toBeLessThan(2000)
  // said in the log (once), and the window can say why the results are by words only
  await call('search:query', 'travel budgets')
  expect(warn).toHaveBeenCalledTimes(1)
  expect(await call('search:meaning-status')).toEqual({ state: 'slow' })
})

it('before the search model is in, no meaning search is asked for, and the window is told why', async () => {
  make('Travel budget', 1, 'travel budget')
  status = { state: 'no-model' }
  await call('search:query', 'travel budget')
  await call('search:page', { text: 'travel budget' })
  expect(asked).toEqual([])
  expect(await call('search:meaning-status')).toEqual({ state: 'no-model' })
  status = { state: 'indexing', done: 2, total: 5 }
  expect(await call('search:meaning-status')).toEqual({ state: 'indexing', done: 2, total: 5 })
})

it('search page: meetings with every word in the title come first, before anything found by meaning alone', async () => {
  const a = make('Kubernetes migration', 1, 'kubernetes migration plan')
  const b = make('Kubernetes migration followup', 2, 'more on the kubernetes migration')
  const loose = [make('Infra', 3), make('Cloud', 4), make('Servers', 5)]
  near = loose.map((m) => hit(m.id))
  const ids = (await call('search:page', { text: 'kubernetes migration' })).results.map((r: { meetingId: string }) => r.meetingId)
  expect(new Set(ids.slice(0, 2))).toEqual(new Set([a.id, b.id]))
  expect(new Set(ids.slice(2))).toEqual(new Set(loose.map((m) => m.id)))
})

it('search page: newest first goes by when a meeting is listed as starting (its calendar event), like the lists', async () => {
  const a = make('Travel budget', 10, 'travel budget')
  const b = make('Offsite', 20)
  store.updateMeeting(a.id, { eventId: 'ev-1', eventStartedAt: 30 })
  near = [hit(b.id)]
  expect((await call('search:page', { text: 'travel budget', newest: true })).results.map((r: { meetingId: string }) => r.meetingId)).toEqual([a.id, b.id])
})

it('search page: later pages come from the order the first page found, so none repeats or goes missing', async () => {
  const ms = Array.from({ length: 120 }, (_, i) => make(`Meeting ${i}`, i))
  let round = 0
  hookSearch(store, undefined, wire(async () => { round++; return (round % 2 ? ms : [...ms].reverse()).map((m) => hit(m.id)) }))
  const pages = []
  for (let offset = 0; offset < 120; offset += 50) pages.push(...(await call('search:page', { text: 'spending on trips', offset })).results.map((r: { meetingId: string }) => r.meetingId))
  expect(pages).toHaveLength(120)
  expect(new Set(pages).size).toBe(120)
  expect(round).toBe(1)
  // a new first page searches again
  await call('search:page', { text: 'spending on trips' })
  expect(round).toBe(2)
})
