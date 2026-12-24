import { afterEach, expect, it, vi } from 'vitest'
import { createCliApp, acceptReread, cliLanguage, progressEvents, textDeltas } from '../src/main/cli/actions'
import { openStore } from '../src/main/store'
import type { NoteView } from '../src/shared/types'
import type { TranscriptionUpdate } from '../src/main/savedTranscription'
import type { CliMethods } from '../src/shared/cliProtocol'

const stores: ReturnType<typeof openStore>[] = []
afterEach(() => { for (const store of stores.splice(0)) store.close() })
function rig() {
  const store = openStore(':memory:'); stores.push(store)
  const meeting = store.createMeeting({ title: 'Planning', startedAt: 1000, endedAt: 61000, state: 'done', attendees: [], eventId: null, app: null })
  store.setNotes(meeting.id, { mine: 'Ship Tuesday' })
  const transcripts = new Set<(update: TranscriptionUpdate) => void>()
  const downloads = new Set<(model: string, fraction: number) => void>()
  const notes = new Set<(view: NoteView) => void>()
  let view: NoteView = { meetingId: meeting.id, mine: 'Ship Tuesday', enhanced: null, edited: false, status: 'idle', draft: '', peopleChanged: false }
  let finish!: () => void
  const written = new Promise<void>(resolve => { finish = resolve })
  const deps: Parameters<typeof createCliApp>[0] = {
    store, models: async () => ({ speech: [], notes: [] }), notesReady: () => true,
    transcribeAgain: async () => ({ ok: true, model: 'whisper-small' }),
    subscribeTranscript: listener => { transcripts.add(listener); return () => { transcripts.delete(listener) } },
    subscribeDownload: listener => { downloads.add(listener); return () => { downloads.delete(listener) } },
    notes: { view: () => view, written: () => written, active: () => view.status === 'waiting' || view.status === 'writing' ? [meeting.id] : [], subscribe: listener => { notes.add(listener); return () => { notes.delete(listener) } } },
    chooseNotes: async spec => ({ spec, ai: { kind: 'claude' } }), defaultNotes: async () => 'local:usual',
    writeAgain: () => true, askOnce: async () => ({ answer: 'Tuesday', sources: [] }),
  }
  return { deps, store, id: meeting.id, transcripts, downloads, notes, finish, setView: (next: Partial<NoteView>) => { view = { ...view, ...next }; for (const listener of notes) listener(view) } }
}
it('maps refusal codes, validates languages and sends text suffixes and bounded progress', () => {
  for (const code of ['not-found', 'busy', 'unavailable', 'failed'] as const) {
    try { acceptReread({ ok: false, code, message: 'Reason' }); expect.unreachable() } catch (error) { expect(error).toMatchObject({ code }) }
  }
  expect(cliLanguage('auto')).toBe('multi'); expect(cliLanguage('fr')).toBe('fr'); expect(() => cliLanguage('zz')).toThrow()
  const text: unknown[] = [], progress: unknown[] = []
  const grow = textDeltas(event => text.push(event))
  grow('Ship'); grow('Ship Tuesday'); grow('Ship Tuesday'); grow('Ship')
  expect(text).toEqual([{ type: 'token', text: 'Ship' }, { type: 'token', text: ' Tuesday' }])
  let now = 0
  const advance = progressEvents(event => progress.push(event), 1000, () => now)
  advance(1); now = 100; advance(2); now = 250; advance(3); advance(1000)
  expect(progress).toHaveLength(3)
})
it('follows a re-read through download, state and progress, including completion during start', async () => {
  const r = rig(), events: CliMethods['retranscribe']['event'][] = []
  r.deps.transcribeAgain = async () => {
    for (const listener of r.downloads) listener('whisper-small', 0.5)
    for (const listener of r.transcripts) { listener({ id: r.id, state: 'waiting-model' }); listener({ id: r.id, state: 'transcribing' }); listener({ id: r.id, ms: 30000 }); listener({ id: r.id, state: 'done' }) }
    return { ok: true, model: 'whisper-small' }
  }
  const result = await createCliApp(r.deps).retranscribe({ id: r.id, wait: true }, event => events.push(event), new AbortController().signal)
  expect(result).toEqual({ state: 'done', model: 'whisper-small', lines: 0 })
  expect(events).toContainEqual({ type: 'download', model: 'whisper-small', fraction: 0.5 })
  expect(events).toContainEqual({ type: 'progress', ms: 30000, ofMs: 60000 })
  expect(r.transcripts.size + r.downloads.size).toBe(0)
})
it('disconnecting removes waiters and does not stop the queued transcription', async () => {
  const r = rig(), abort = new AbortController()
  const result = createCliApp(r.deps).retranscribe({ id: r.id, wait: true }, () => {}, abort.signal)
  await Promise.resolve(); abort.abort()
  await expect(result).rejects.toMatchObject({ code: 'stopped' })
  expect(r.transcripts.size + r.downloads.size).toBe(0)
  expect(await createCliApp(r.deps).retranscribe({ id: r.id, wait: false }, () => {}, new AbortController().signal)).toMatchObject({ state: 'queued' })
})
it('writes through the button path, streams notes and returns saved Markdown with its choice', async () => {
  const r = rig(), events: CliMethods['summarize']['event'][] = []
  const write = vi.fn(() => { r.setView({ status: 'waiting', step: 'loading' }); return true })
  r.deps.writeAgain = write
  const result = createCliApp(r.deps).summarize({ id: r.id, model: 'claude', instruction: 'Keep it brief', wait: true }, event => events.push(event), new AbortController().signal)
  await vi.waitFor(() => expect(write).toHaveBeenCalled())
  r.setView({ status: 'writing', draft: '## Plan' })
  r.store.setNotes(r.id, { enhanced: '## Plan\nShip Tuesday', summaryModel: 'claude' }); r.setView({ status: 'done' }); r.finish()
  expect(await result).toEqual({ state: 'done', model: 'claude', summary: '## Plan\nShip Tuesday' })
  expect(write).toHaveBeenCalledWith(r.id, 'Keep it brief', { spec: 'claude', ai: { kind: 'claude' } })
  expect(events).toContainEqual({ type: 'state', state: 'loading' })
  expect(events).toContainEqual({ type: 'text', text: '## Plan' })
  expect(r.notes.size).toBe(0)
})
it('validates context, availability and busy states before starting work', async () => {
  const r = rig(), signal = new AbortController().signal, app = createCliApp(r.deps)
  await expect(app.ask({ question: 'When?', meetings: ['missing'] }, () => {}, signal)).rejects.toMatchObject({ code: 'not-found' })
  await expect(app.ask({ question: 'When?', folder: 'missing' }, () => {}, signal)).rejects.toMatchObject({ code: 'not-found' })
  r.store.updateMeeting(r.id, { state: 'recording' })
  await expect(app.summarize({ id: r.id, wait: false }, () => {}, signal)).rejects.toMatchObject({ code: 'busy' })
  r.store.updateMeeting(r.id, { state: 'done' }); r.deps.notesReady = () => false
  await expect(app.summarize({ id: r.id, wait: false }, () => {}, signal)).rejects.toMatchObject({ code: 'unavailable' })
  r.deps.askOnce = async () => ({ unavailable: 'recording' })
  await expect(app.ask({ question: 'When?' }, () => {}, signal)).rejects.toMatchObject({ code: 'unavailable' })
})
it('passes context, cancellation and an unlimited timeout to Ask', async () => {
  const r = rig(), events: unknown[] = [], signal = new AbortController().signal
  const ask = vi.fn<Parameters<typeof createCliApp>[0]['askOnce']>(async (_question, _chips, options) => { options?.onText?.('Ship'); options?.onText?.('Ship Tuesday'); return { answer: 'Ship Tuesday', sources: [] } })
  r.deps.askOnce = ask
  await createCliApp(r.deps).ask({ question: 'When?', meetings: [r.id] }, event => events.push(event), signal)
  expect(ask).toHaveBeenCalledWith('When?', [{ kind: 'meeting', id: r.id }], expect.objectContaining({ signal, timeoutMs: Infinity }))
  expect(events).toEqual([{ type: 'token', text: 'Ship' }, { type: 'token', text: ' Tuesday' }])
})

it('reports only active meetings from transcript progress and the live notes view', async () => {
  const r = rig(), other = r.store.createMeeting({ title: 'Other', state: 'done', startedAt: 2, endedAt: 3, eventId: null, app: null, attendees: [] })
  r.store.updateMeeting(r.id, { transcriptionState: 'transcribing', transcriptionModel: 'chosen', durationMs: 50000 })
  r.deps.transcriptProgress = () => 12000
  r.deps.notes.view = id => ({ meetingId: id, mine: '', enhanced: null, edited: false, draft: '', peopleChanged: false, status: id === other.id ? 'waiting' : 'idle', ...(id === other.id ? { step: 'loading' } : {}) })
  r.deps.notes.active = () => [other.id]
  const app = createCliApp(r.deps), signal = new AbortController().signal
  expect((await app.activity({}, () => {}, signal)).meetings).toEqual(expect.arrayContaining([
    { id: r.id, transcription: { state: 'transcribing', model: 'chosen', ms: 12000, ofMs: 50000 } },
    { id: other.id, summary: { state: 'loading' } },
  ]))
  r.store.updateMeeting(r.id, { transcriptionState: 'done' })
  r.deps.notes.view = id => ({ meetingId: id, mine: '', enhanced: null, edited: false, draft: '', peopleChanged: false, status: 'waiting', step: 'transcribing' })
  r.deps.notes.active = () => [r.id, other.id]
  expect((await app.activity({}, () => {}, signal)).meetings.find(m => m.id === r.id)?.transcription?.state).toBe('transcribing')
  r.deps.notes.view = id => ({ meetingId: id, mine: '', enhanced: null, edited: false, draft: '', peopleChanged: false, status: 'done' })
  r.deps.notes.active = () => []
  expect((await app.activity({}, () => {}, signal)).meetings).toEqual([])
})
