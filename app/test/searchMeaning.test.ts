import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { openStore, type Store } from '../src/main/store'
import { hookSearch } from '../src/main/searchIpc'
import type { MeaningHit, MeaningSearch } from '../src/main/library/meaning'
import type { LibraryChunk } from '../src/main/library/store'

const handlers = new Map<string, (...args: unknown[]) => unknown>()
vi.mock('electron', () => ({ default: {}, app: { getLocale: () => 'en-US' },
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler) },
}))
const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!({}, ...args) as Promise<any>
let store: Store
let near: MeaningHit[]
let asked: Array<{ q: string; within?: Set<string> }>
const meaning: MeaningSearch = async (q, o = {}) => {
  asked.push({ q, within: o.within })
  return near.filter((h) => !o.within || o.within.has(h.meetingId)).slice(0, o.limit ?? 50)
}
const make = (title: string, startedAt: number, said?: string) => {
  const m = store.createMeeting({ title, startedAt, endedAt: startedAt + 1, eventId: null, app: null, state: 'done', attendees: [] })
  if (said) store.addSegments([{ meetingId: m.id, track: 'them', startMs: 0, endMs: 1000, text: said, speaker: null }])
  return m
}
const hit = (meetingId: string, kind: LibraryChunk['kind'] = 'transcript', text = 'we talked about spending on trips', score = 0.8): MeaningHit =>
  ({ meetingId, score, chunk: { id: 1, meetingId, startMs: 0, endMs: 1000, text, speakers: [], kind } })

beforeEach(() => { store = openStore(':memory:'); near = []; asked = []; hookSearch(store, undefined, meaning) })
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
  hookSearch(store, undefined, async () => { throw new Error('engine gone') })
  expect((await call('search:query', 'travel budget')).map((c: { meetingId: string }) => c.meetingId)).toEqual([words.id])
  expect(errors).toHaveBeenCalled()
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
