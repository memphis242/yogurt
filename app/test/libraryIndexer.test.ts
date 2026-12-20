import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore, type Store } from '../src/main/store'
import { Library } from '../src/main/library/store'
import { createEmbedder } from '../src/main/library/embedder'
import { createIndexer } from '../src/main/library/indexer'
import { createQueue } from '../src/main/notes/queue'
import { FakeEngine } from '../src/main/notes/fake'
import { mergeBackup } from '../src/main/backup'
import { acrossMeetings, readingChunks, readingLines, statementsRun } from './fixtures/statements'

const dirs: string[] = []
const stores: Store[] = []
afterEach(() => {
  vi.restoreAllMocks()
  stores.splice(0).forEach((s) => s.close())
  dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }))
})

function rig(o: { embedPath?: string; recording?: () => boolean; pause?: () => Promise<unknown>; onEmbed?: (texts: string[]) => void } = {}) {
  const d = mkdtempSync(join(tmpdir(), 'yogurt-indexer-'))
  dirs.push(d)
  const store = openStore(join(d, 'yogurt.db'))
  stores.push(store)
  // every statement from here on, in full: what a job reads of the library
  const ran = statementsRun(store.db)
  const library = new Library(store.db)
  const engine = new FakeEngine()
  const embedded: string[][] = []
  const spy = { embed: async (p: string, texts: string[]) => { embedded.push(texts); o.onEmbed?.(texts); await new Promise((res) => setTimeout(res, 1)); return engine.embed(p, texts) }, unloadEmbed: async () => {} }
  let path = o.embedPath
  const embedder = createEmbedder({ engine: spy, modelPath: () => path, id: 'gemma', dims: 64 })
  const queue = createQueue({ recording: o.recording ?? (() => false), smallMac: false })
  /** how many jobs went into the queue */
  const jobs = { count: 0 }
  const indexer = createIndexer({ store, library, embedder, queue: { enqueue: (job, kind, id) => { jobs.count++; return queue.enqueue(job, kind, id) } }, pause: o.pause })
  /** how many times the whole library was gone through, for chunks or for vectors */
  const pages = vi.spyOn(library, 'page')
  const sweeps = () => pages.mock.calls.filter(([, after]) => after === undefined).length
  return { store, library, embedder, indexer, queue, embedded, ran, jobs, pages, sweeps, setPath: (p: string) => { path = p } }
}
let startedAt = 1000
const meeting = (s: Store, title: string, lines: string[], state: 'done' | 'recording' = 'done') => {
  const m = s.createMeeting({ title, startedAt: startedAt += 1000, endedAt: startedAt + 500, eventId: null, app: null, attendees: [{ name: 'Tarun Shah', email: null }], state })
  s.addSegments(lines.map((text, i) => ({ meetingId: m.id, track: i % 2 ? 'them' as const : 'me' as const, startMs: i * 1000, endMs: i * 1000 + 900, text, speaker: i % 2 ? 'Bo Park' : null })))
  return m
}

describe('indexing meetings for chat across them', () => {
  it('chunks every finished meeting, then embeds the chunks with the meeting title, in the background', async () => {
    const r = rig({ embedPath: '/m/e.gguf' })
    const a = meeting(r.store, 'Pricing', ['The price is twenty dollars', 'Too much for us'])
    meeting(r.store, 'Live one', ['still going'], 'recording')
    await r.indexer.schedule()
    expect(r.library.chunksOf(a.id).map((c) => c.text)).toEqual(['You: The price is twenty dollars\nBo Park: Too much for us'])
    expect(r.library.people()).toEqual([{ meetingId: a.id, people: ['Tarun Shah', 'Bo Park'] }])
    expect(r.embedded.flat()).toEqual(['title: Pricing | text: You: The price is twenty dollars\nBo Park: Too much for us'])
    const v = r.library.vectors(r.embedder.model())
    expect(v).toHaveLength(1)
    expect(v[0].vector).toHaveLength(64)
    // nothing changed: a second pass does nothing
    await r.indexer.schedule()
    expect(r.embedded).toHaveLength(1)
  })

  it('without the embedding model yet, meetings are still chunked (word search works); vectors come once it lands', async () => {
    const r = rig()
    const a = meeting(r.store, 'Pricing', ['The price is twenty dollars'])
    await r.indexer.schedule()
    expect(r.library.chunksOf(a.id)).toHaveLength(1)
    expect(r.embedded).toEqual([])
    r.setPath('/m/e.gguf')
    await r.indexer.schedule()
    expect(r.library.vectors(r.embedder.model())).toHaveLength(1)
  })

  it('a meeting whose lines change is chunked and embedded again; its search vectors follow', async () => {
    const r = rig({ embedPath: '/m/e.gguf' })
    const a = meeting(r.store, 'Pricing', ['The price is twenty dollars'])
    await r.indexer.schedule()
    expect(r.indexer.vectors().top((await r.embedder.query('price'))!, 5)).toHaveLength(1)
    r.store.addSegments([{ meetingId: a.id, track: 'me', startMs: 9000, endMs: 9500, text: 'And the launch is Tuesday', speaker: null }])
    await r.indexer.schedule()
    const ids = r.library.chunksOf(a.id).map((c) => c.id)
    expect(r.indexer.vectors().top((await r.embedder.query('launch'))!, 5)).toEqual(ids)
  })

  it('a meeting in the Trash is out of the search vectors; restored, it is back', async () => {
    const r = rig({ embedPath: '/m/e.gguf' })
    const a = meeting(r.store, 'Pricing', ['The price is twenty dollars'])
    await r.indexer.schedule()
    const q = (await r.embedder.query('price'))!
    r.store.trashMeeting(a.id, 1); r.indexer.forget(a.id)
    expect(r.indexer.vectors().top(q, 5)).toEqual([])
    r.store.restoreMeeting(a.id); r.indexer.restored(a.id)
    expect(r.indexer.vectors().top(q, 5)).toHaveLength(1)
    // read fresh (a launch): the Trash is left out
    r.store.trashMeeting(a.id, 2)
    await r.indexer.refresh()
    expect(r.indexer.vectors().top(q, 5)).toEqual([])
  })

  it('stops between batches when other work comes, keeping what it embedded; it picks up there', async () => {
    // other work comes while the first batch is with the model
    const ac = new AbortController()
    const r = rig({ embedPath: '/m/e.gguf', onEmbed: () => ac.abort() })
    for (let i = 0; i < 20; i++) meeting(r.store, `Meeting ${i}`, [`line ${i}`])
    await r.indexer.pass(ac.signal)
    const some = r.library.vectors(r.embedder.model()).length
    expect(some).toBeGreaterThan(0)
    expect(some).toBeLessThan(20)
    await r.indexer.schedule()
    expect(r.library.vectors(r.embedder.model())).toHaveLength(20)
  })
})

it('replaces chunks and vectors even when the transcript length and timestamps are unchanged',async()=>{
 const r=rig({embedPath:'/m/e.gguf'}),m=meeting(r.store,'Review',['Old words'])
 await r.indexer.schedule();const old=r.library.chunksOf(m.id)[0].id;r.indexer.vectors()
 r.store.beginTranscriptionReplacement(m.id);r.store.addTranscriptionDraft(m.id,[{meetingId:m.id,track:'me',startMs:0,endMs:900,text:'New words',speaker:null}]);r.store.commitTranscriptionDraft(m.id)
 await r.indexer.ensure([m.id]);expect(r.library.chunksOf(m.id)[0].text).toContain('New words');expect(r.library.chunksOf(m.id)[0].id).not.toBe(old)
 expect(r.library.vectors(r.embedder.model())).toEqual([])
 await r.indexer.schedule();expect(r.library.vectors(r.embedder.model())).toHaveLength(1)
})

describe('a meeting that changed costs that meeting, not the library', () => {
  const chunkIds = (r: ReturnType<typeof rig>, id: string) => r.library.chunksOf(id).map((c) => c.id)

  it('it alone is looked at and indexed again: no other meeting is read and the library is not gone through', async () => {
    const r = rig({ embedPath: '/m/e.gguf' })
    const a = meeting(r.store, 'Pricing', ['The price is twenty dollars']), b = meeting(r.store, 'Hiring', ['We need two engineers'])
    await r.indexer.schedule()
    const before = { a: chunkIds(r, a.id), b: chunkIds(r, b.id) }
    // both get a new title; the indexer hears of one
    r.store.updateMeeting(a.id, { title: 'Pricing call' })
    r.store.updateMeeting(b.id, { title: 'Hiring loop' })
    const sweeps = r.sweeps()
    r.ran.length = 0; r.embedded.length = 0
    await r.indexer.changed(a.id)
    expect(r.sweeps()).toBe(sweeps)
    expect(acrossMeetings(r.ran)).toEqual([])
    expect(chunkIds(r, a.id)).not.toEqual(before.a)
    expect(r.embedded.flat()).toEqual(['title: Pricing call | text: You: The price is twenty dollars'])
    expect(r.library.vectors(r.embedder.model()).map((v) => v.meetingId).sort()).toEqual([a.id, b.id].sort())
    // the other one was not touched: it is still due, for when it is its turn
    expect(chunkIds(r, b.id)).toEqual(before.b)
    expect(r.library.stale(b.id)).toBeDefined()
    // the pass at the next launch finds it
    await r.indexer.schedule()
    expect(chunkIds(r, b.id)).not.toEqual(before.b)
    expect(r.library.stale(b.id)).toBeUndefined()
  })

  it('new lines in one meeting of many: its lines are read, nobody else\'s', async () => {
    const r = rig({ embedPath: '/m/e.gguf' })
    const all = Array.from({ length: 12 }, (_, i) => meeting(r.store, `Meeting ${i}`, [`line ${i}`, `answer ${i}`]))
    await r.indexer.schedule()
    const before = all.map((m) => chunkIds(r, m.id))
    r.store.addSegments([{ meetingId: all[5].id, track: 'me', startMs: 9000, endMs: 9500, text: 'And the launch is Tuesday', speaker: null }])
    const sweeps = r.sweeps()
    r.ran.length = 0
    await r.indexer.changed(all[5].id)
    expect(r.library.chunksOf(all[5].id)[0].text).toContain('And the launch is Tuesday')
    expect(all.map((m) => chunkIds(r, m.id)).filter((ids, i) => String(ids) !== String(before[i]))).toHaveLength(1)
    // counted once and read once to be chunked, by its id
    expect(readingLines(r.ran)).toHaveLength(2)
    expect(acrossMeetings(r.ran)).toEqual([])
    expect(r.sweeps()).toBe(sweeps)
    expect(r.library.vectors(r.embedder.model())).toHaveLength(12)
  })

  it('a meeting in step that reports a change reads no line and no chunk', async () => {
    const r = rig({ embedPath: '/m/e.gguf' })
    const a = meeting(r.store, 'Pricing', ['The price is twenty dollars'])
    meeting(r.store, 'Hiring', ['We need two engineers'])
    await r.indexer.schedule()
    r.ran.length = 0; r.embedded.length = 0
    await r.indexer.changed(a.id)
    expect(r.ran.length).toBeGreaterThan(0)
    expect([readingLines(r.ran), readingChunks(r.ran), r.embedded]).toEqual([[], [], []])
  })

  it('lines that changed with no word to the indexer are found by the next job, wherever they are', async () => {
    const r = rig({ embedPath: '/m/e.gguf' })
    const a = meeting(r.store, 'Pricing', ['The price is twenty dollars']), b = meeting(r.store, 'Hiring', ['We need two engineers', 'Agreed']), c = meeting(r.store, 'Roadmap', ['Ship in May'])
    await r.indexer.schedule()
    const before = chunkIds(r, c.id)
    // the name of who spoke arrives after the meeting, as the call's names do
    r.store.setSegmentSpeakers([{ id: r.store.segments(b.id)[1].id, speaker: 'Ana Ruiz' }])
    const sweeps = r.sweeps()
    r.ran.length = 0
    await r.indexer.changed(a.id)
    expect(acrossMeetings(r.ran)).toEqual([])
    expect(r.sweeps()).toBe(sweeps)
    expect(r.library.chunksOf(b.id)[0].text).toContain('Ana Ruiz: Agreed')
    expect(r.library.vectors(r.embedder.model()).map((v) => v.meetingId).sort()).toEqual([a.id, b.id, c.id].sort())
    expect(chunkIds(r, c.id)).toEqual(before)
  })

  it('back from the Trash, a meeting is looked at again without waiting for a pass', async () => {
    const r = rig({ embedPath: '/m/e.gguf' })
    const a = meeting(r.store, 'Pricing', ['The price is twenty dollars'])
    await r.indexer.schedule()
    r.store.trashMeeting(a.id, 1); r.indexer.forget(a.id)
    r.store.addSegments([{ meetingId: a.id, track: 'me', startMs: 9000, endMs: 9500, text: 'And the launch is Tuesday', speaker: null }])
    await r.indexer.schedule()
    expect(r.library.chunksOf(a.id)[0].text).not.toContain('Tuesday')
    const sweeps = r.sweeps()
    r.store.restoreMeeting(a.id); r.indexer.restored(a.id)
    await vi.waitFor(() => expect(r.library.vectors(r.embedder.model())).toHaveLength(1))
    expect(r.library.chunksOf(a.id)[0].text).toContain('And the launch is Tuesday')
    expect(r.indexer.vectors().top((await r.embedder.query('launch'))!, 5)).toEqual(chunkIds(r, a.id))
    expect(r.sweeps()).toBe(sweeps)
  })

  it('a search reaching a few meetings reads those and no others; their vectors come with the next job', async () => {
    const r = rig({ embedPath: '/m/e.gguf' })
    const a = meeting(r.store, 'Pricing', ['The price is twenty dollars']), b = meeting(r.store, 'Hiring', ['We need two engineers']), c = meeting(r.store, 'Roadmap', ['Ship in May'])
    await r.indexer.changed(c.id)
    r.ran.length = 0
    await r.indexer.ensure([a.id])
    expect(r.library.chunksOf(a.id).map((x) => x.text)).toEqual(['You: The price is twenty dollars'])
    expect(r.library.hasChunks(b.id)).toBe(false)
    expect(acrossMeetings(r.ran)).toEqual([])
    expect(r.sweeps()).toBe(0)
    // asked again with nothing changed, not a line is read
    r.ran.length = 0
    await r.indexer.ensure([a.id, c.id])
    expect(readingLines(r.ran)).toEqual([])
    // a job for another meeting embeds what the search chunked
    expect(r.library.vectors(r.embedder.model()).map((v) => v.meetingId)).toEqual([c.id])
    await r.indexer.changed(c.id)
    expect(r.library.vectors(r.embedder.model()).map((v) => v.meetingId).sort()).toEqual([a.id, c.id].sort())
    expect(r.sweeps()).toBe(0)
  })
})

describe('a pass over the whole library', () => {
  it('asked for again and again while one runs, joins it: one job, and the library gone through once more at most', async () => {
    let again: Array<Promise<unknown>> | undefined
    const r = rig({ embedPath: '/m/e.gguf', onEmbed: () => { again ??= [r.indexer.schedule(), r.indexer.schedule(), r.indexer.schedule(), r.indexer.changed(late.id)] } })
    for (let i = 0; i < 5; i++) meeting(r.store, `Meeting ${i}`, [`line ${i}`])
    const late = meeting(r.store, 'Late', ['one more'])
    await Promise.all([r.indexer.schedule(), r.indexer.schedule(), r.indexer.schedule()])
    expect(again).toHaveLength(4)
    await Promise.all(again!)
    expect(r.jobs.count).toBe(1)
    // a round goes through the library twice (what to chunk, what to embed); seven requests made two rounds
    expect(r.sweeps()).toBeLessThanOrEqual(4)
    expect(r.library.vectors(r.embedder.model())).toHaveLength(6)
  })

  it('whoever asks while it runs is answered when everything asked for is done', async () => {
    let asked: Promise<unknown> | undefined
    const r = rig({ embedPath: '/m/e.gguf', onEmbed: () => {
      if (asked) return
      const m = meeting(r.store, 'Came in meanwhile', ['fresh words'])
      asked = r.indexer.changed(m.id).then(() => r.library.vectors(r.embedder.model()).filter((v) => v.meetingId === m.id).length)
    } })
    meeting(r.store, 'Pricing', ['The price is twenty dollars'])
    await r.indexer.schedule()
    expect(await asked).toBe(1)
    expect(r.jobs.count).toBe(1)
  })

  it('meetings that change during a recording wait in one job, and each is looked at when the recording ends', async () => {
    let recording = true
    const r = rig({ embedPath: '/m/e.gguf', recording: () => recording })
    const a = meeting(r.store, 'Pricing', ['The price is twenty dollars']), b = meeting(r.store, 'Hiring', ['We need two engineers'])
    const done = [r.indexer.changed(a.id), r.indexer.changed(b.id), r.indexer.changed(a.id)]
    await new Promise((res) => setTimeout(res, 5))
    expect([r.library.hasChunks(a.id), r.library.hasChunks(b.id), r.jobs.count]).toEqual([false, false, 1])
    recording = false
    r.queue.recordingChanged()
    await Promise.all(done)
    expect(r.library.vectors(r.embedder.model()).map((v) => v.meetingId).sort()).toEqual([a.id, b.id].sort())
    expect(r.jobs.count).toBe(1)
    expect(r.sweeps()).toBe(0)
  })

  it('gives the thread back between meetings, however many there are', async () => {
    // a clock that moves 3 ms every time it is read: a slice is used up after a meeting or two
    let clock = 0, pauses = 0, since = 0, most = 0
    vi.spyOn(performance, 'now').mockImplementation(() => clock += 3)
    const r = rig({ pause: async () => { pauses++; since = 0 } })
    const looked = vi.spyOn(r.library, 'stale')
    const original = looked.getMockImplementation()
    looked.mockImplementation((id) => { most = Math.max(most, ++since); return original ? original(id) : Library.prototype.stale.call(r.library, id) })
    const all = Array.from({ length: 40 }, (_, i) => meeting(r.store, `Meeting ${i}`, [`line ${i}`]))
    await r.indexer.schedule()
    expect(all.every((m) => r.library.hasChunks(m.id))).toBe(true)
    expect(pauses).toBeGreaterThanOrEqual(20)
    expect(most).toBeLessThanOrEqual(2)
    // a search over all of them does the same
    pauses = 0
    await r.indexer.ensure(all.map((m) => m.id))
    expect(pauses).toBeGreaterThanOrEqual(20)
  })

  it('over a library in step, reads no line and no chunk', async () => {
    const r = rig({ embedPath: '/m/e.gguf' })
    for (let i = 0; i < 6; i++) meeting(r.store, `Meeting ${i}`, [`line ${i}`])
    await r.indexer.schedule()
    r.ran.length = 0; r.embedded.length = 0
    await r.indexer.schedule()
    expect(r.ran.length).toBeGreaterThan(0)
    expect([readingLines(r.ran), readingChunks(r.ran), r.embedded]).toEqual([[], [], []])
  })

  it('a library indexed before lines were counted keeps its chunks and vectors: nothing is made or embedded again', async () => {
    const r = rig({ embedPath: '/m/e.gguf' })
    const all = Array.from({ length: 6 }, (_, i) => meeting(r.store, `Meeting ${i}`, [`line ${i}`]))
    await r.indexer.schedule()
    const before = all.map((m) => r.library.chunksOf(m.id).map((c) => c.id))
    // as an older version left it: nothing counted, nothing marked as read
    r.store.db.exec('UPDATE library_sources SET lines = NULL, embedded = NULL')
    r.ran.length = 0; r.embedded.length = 0
    await r.indexer.schedule()
    expect(acrossMeetings(r.ran)).toEqual([])
    expect(all.map((m) => r.library.chunksOf(m.id).map((c) => c.id))).toEqual(before)
    expect(r.embedded).toEqual([])
    expect(r.library.vectors(r.embedder.model())).toHaveLength(6)
    // each was counted once; the pass after reads none of it
    r.ran.length = 0
    await r.indexer.schedule()
    expect([readingLines(r.ran), readingChunks(r.ran)]).toEqual([[], []])
  })

  it('stopped part way through the library, it carries on from what it did', async () => {
    const ac = new AbortController()
    let pauses = 0
    let clock = 0
    vi.spyOn(performance, 'now').mockImplementation(() => clock += 3)
    const r = rig({ pause: async () => { if (++pauses === 5) ac.abort() } })
    const all = Array.from({ length: 40 }, (_, i) => meeting(r.store, `Meeting ${i}`, [`line ${i}`]))
    await r.indexer.pass(ac.signal)
    const some = all.filter((m) => r.library.hasChunks(m.id)).length
    expect(some).toBeGreaterThan(0)
    expect(some).toBeLessThan(40)
    // the next job of any kind finishes the pass
    await r.indexer.changed(all[0].id)
    expect(all.every((m) => r.library.hasChunks(m.id))).toBe(true)
  })

  it('meetings that came in from a backup are chunked and embedded by the pass after it', async () => {
    const from = rig({ embedPath: '/m/e.gguf' }), into = rig({ embedPath: '/m/e.gguf' })
    const theirs = [meeting(from.store, 'Pricing', ['The price is twenty dollars']), meeting(from.store, 'Hiring', ['We need two engineers'])]
    await from.indexer.schedule()
    const mine = meeting(into.store, 'Roadmap', ['Ship in May'])
    await into.indexer.schedule()
    mergeBackup(into.store.db, from.store.db)
    await into.indexer.refresh()
    expect(theirs.map((m) => into.library.chunksOf(m.id).map((c) => c.text))).toEqual([['You: The price is twenty dollars'], ['You: We need two engineers']])
    expect(theirs.map((m) => into.library.stale(m.id))).toEqual([undefined, undefined])
    expect(into.library.vectors(into.embedder.model()).map((v) => v.meetingId).sort()).toEqual([mine.id, ...theirs.map((m) => m.id)].sort())
    // their vectors came with them: only what was missing went to the model
    expect(into.embedded.flat()).toEqual(['title: Roadmap | text: You: Ship in May'])
    expect(into.indexer.vectors().top((await into.embedder.query('price'))!, 5)).toHaveLength(3)
  })

  it('one that fails is asked for again with the next change', async () => {
    const r = rig({ embedPath: '/m/e.gguf' })
    const a = meeting(r.store, 'Pricing', ['The price is twenty dollars']), b = meeting(r.store, 'Hiring', ['We need two engineers'])
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    r.pages.mockImplementationOnce(() => { throw new Error('the disk said no') })
    await r.indexer.schedule()
    expect(said).toHaveBeenCalled()
    expect([r.library.hasChunks(a.id), r.library.hasChunks(b.id)]).toEqual([false, false])
    await r.indexer.changed(a.id)
    expect([r.library.hasChunks(a.id), r.library.hasChunks(b.id)]).toEqual([true, true])
  })
})

describe('a search engine stopped part way (the watchdog, a crash)', () => {
  it('the job fails, is reported until one works, and is tried again by itself with what it had left', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      let fail = true
      const r = rig({ embedPath: '/m/e.gguf', onEmbed: () => { if (fail) throw new Error('The search engine took over 60 s to embed 4 texts and was stopped') } })
      meeting(r.store, 'Planning', ['we talked about the launch'])
      const done = r.indexer.schedule()
      await vi.advanceTimersByTimeAsync(100)
      await done
      expect(r.indexer.failure()).toMatch(/took over 60 s/)
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('trying again in 30 s'), expect.anything())
      expect(r.library.vectors(r.embedder.model())).toEqual([])
      fail = false
      await vi.advanceTimersByTimeAsync(30_000)
      for (let i = 0; i < 50 && !r.library.vectors(r.embedder.model()).length; i++) await vi.advanceTimersByTimeAsync(10)
      expect(r.library.vectors(r.embedder.model())).toHaveLength(1)
      expect(r.indexer.failure()).toBeUndefined()
    } finally { vi.useRealTimers() }
  })
})
