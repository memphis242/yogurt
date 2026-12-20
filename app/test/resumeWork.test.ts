import { readFileSync } from 'node:fs'
import { transpileModule, ScriptTarget, ModuleKind } from 'typescript'
import { afterEach, expect, it, vi } from 'vitest'
import { openStore } from '../src/main/store'
import { activeMeeting, initMeetings, onMeetingStart, onMeetingStopSaved, resumeMeeting, stopMeeting } from '../src/main/meeting'
import { createSavedTranscriptions } from '../src/main/savedTranscription'
import { createQueue } from '../src/main/notes/queue'
import { hookNotes } from '../src/main/notes'
import { FOLLOW_UP_HEAD } from '../src/main/notes/enhance'
import { gistPrompt } from '../src/main/notes/gist'
import { transcriptionBusy } from '../src/shared/transcription'
import type { StartResult } from '../src/shared/types'
import type { Settings } from '../src/main/settings'

// Execute the actual IPC handler without booting Electron or duplicating its orchestration.
const main = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8')
const begin = main.indexOf("  ipcMain.handle('meetings:resume',")
const source = main.slice(begin, main.indexOf('  const waitsForMeeting', begin))
function handler(deps: Record<string, unknown>) {
  let resume!: (_event: unknown, id: string) => Promise<StartResult>
  const compiled = transpileModule(source, { compilerOptions: { target: ScriptTarget.ES2022, module: ModuleKind.ESNext } }).outputText
  new Function(...Object.keys(deps), 'ipcMain', `let resumingId = null; ${compiled}`)(...Object.values(deps), { handle: (_name: string, fn: typeof resume) => { resume = fn } })
  return (id: string) => resume({}, id)
}
const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const clean of cleanup.splice(0).reverse()) await clean(); vi.restoreAllMocks() })
const line = (id: string, startMs: number, text: string) => ({ meetingId: id, track: 'them' as const, startMs, endMs: startMs + 1000, text, speaker: null })

function setup(settings: Settings = {}) {
  const store = openStore(':memory:'); cleanup.push(() => store.close())
  initMeetings(store, () => settings)
  const m = store.createMeeting({ title: 'Planning', titleSource: 'calendar', startedAt: 1, endedAt: 2, state: 'stopped', attendees: [], eventId: null, app: null })
  store.setNotes(m.id, { mine: 'Keep my notes.', enhanced: 'Keep the previous summary.', edited: true })
  store.addSegments([line(m.id, 0, 'First decision.')])
  const queue = createQueue({ recording: () => !!activeMeeting(), smallMac: true })
  const chat = vi.fn(async (_prompt: string, token: (text: string) => void): Promise<string> => { if (_prompt.startsWith(FOLLOW_UP_HEAD)) return 'NONE'; const result = '## Decisions\nCombined decision.\n## Discussion\nCombined discussion.\n## Next steps\n- **You:** Follow up.'; token(result); return result })
  const signals: AbortSignal[] = []
  const transcribed = vi.fn(async (_id: string) => {})
  const notes = hookNotes({ store, queue, model: { llm: async signal => { if (signal) signals.push(signal); return { contextSize: 32000, count: async texts => texts.map(() => 1), chat } } },
    transcribed, language: () => 'en', onStop: fn => cleanup.push(onMeetingStopSaved(fn)), send: () => {}, changed: () => {} })
  const summarize = vi.fn((id: string) => { void notes.writeAgain(id) })
  const transcribe = vi.fn(async (_id: string, _tracks: unknown, _options: any) => true)
  const jobs = createSavedTranscriptions({ store, ready: () => true, recording: () => !!activeMeeting(),
    tracks: async () => ({ them: (async function* () { yield new Float32Array(1600) })() }), transcribe, summarize, changed: () => {} })
  cleanup.push(async () => { stopMeeting(m.id); jobs.shutdown(); await vi.waitFor(() => expect(jobs.owns(m.id)).toBe(false)); await notes.stop(m.id) })
  cleanup.push(onMeetingStart(started => { store.clearTranscriptionState(started.id); jobs.pause(); queue.recordingChanged() }))
  cleanup.push(onMeetingStopSaved(() => { jobs.resume(); queue.recordingChanged() }))
  const prepareAppend = vi.fn(async () => ({ part: 1, startMs: 2000 }))
  const cancelTranscript = vi.fn(async (_id: string) => {})
  const deps = { store, activeMeeting, isId: (id: unknown) => typeof id === 'string', uploads: { owns: () => false },
    transcriptionBusy, stopSavePending: () => false, finishing: false, notes, savedTranscriptions: jobs,
    recordingFinished: async () => {}, transcriptFinished: transcribed, cancelTranscript, callNames: { finished: async () => {} },
    rejoined: Promise.resolve(), prepareAppend, join: (...parts: string[]) => parts.join('/'), userDataDir: () => '/synthetic',
    resumeMeeting, goTo: vi.fn() }
  return { store, m, notes, jobs, transcribe, summarize, chat, signals, deps, prepareAppend, cancelTranscript }
}

it.each([false, true])('Resume cancels a saved transcript (replacement=%s), keeps saved content, and generates once after the next Stop', async replacement => {
  const s = setup(), { id } = s.m
  s.store.updateMeeting(id, { transcriptionDeferred: true, transcriptionPending: true })
  const before = s.store.notes(id), lines = s.store.segments(id)
  let aborted = false
  s.transcribe.mockImplementationOnce(async (_id, _tracks, options) => {
    if (replacement) options.save([line(id, 0, 'Unfinished replacement.')])
    await new Promise<void>(resolve => options.signal.addEventListener('abort', () => { aborted = true; resolve() }, { once: true }))
    return false
  })
  await s.jobs.start(id, replacement)
  await vi.waitFor(() => expect(s.transcribe).toHaveBeenCalledOnce())
  const resume = handler(s.deps)
  try {
    expect(await resume(id)).toEqual({ id })
    expect(aborted).toBe(true)
    expect(s.jobs.owns(id)).toBe(false)
    expect(s.store.meeting(id)).toMatchObject({ state: 'recording', transcriptionDeferred: true, transcriptionPending: true })
    expect(transcriptionBusy(s.store.meeting(id)?.transcriptionState)).toBe(false)
    expect(s.notes.view(id).status).not.toBe('writing')
    expect(s.store.notes(id)).toEqual(before)
    expect(s.store.segments(id)).toEqual(lines)
    expect(s.summarize).not.toHaveBeenCalled()
    s.jobs.stop(id); await s.jobs.pump()
    expect(s.transcribe).toHaveBeenCalledOnce()
    s.transcribe.mockImplementationOnce(async (_id, _tracks, options) => {
      expect(options.fromMs).toEqual({ them: 1000 })
      s.store.addSegments([line(id, 1000, 'Previously unfinished words.'), line(id, 2000, 'Resumed decision.')])
      return true
    })
    stopMeeting(id)
    await vi.waitFor(() => expect(s.summarize).toHaveBeenCalledExactlyOnceWith(id))
    await vi.waitFor(() => expect(s.notes.view(id).status).toBe('done'))
    expect(s.transcribe).toHaveBeenCalledTimes(2)
    expect(s.summarize).toHaveBeenCalledExactlyOnceWith(id)
    expect(s.chat.mock.calls.filter(([prompt]) => !prompt.startsWith(FOLLOW_UP_HEAD) && !prompt.startsWith(gistPrompt))).toHaveLength(1)
    expect(s.chat.mock.calls[0][0]).toContain('First decision.')
    expect(s.chat.mock.calls[0][0]).toContain('Resumed decision.')
    expect(s.store.notes(id).mine).toBe(before.mine)
  } finally { s.jobs.stop(id) }
})

it('Resume in a meeting stopped while it was finished off records on; the next Stop reads from where its lines end, once, and writes the summary', async () => {
  const s = setup(), { id } = s.m
  // as Stop leaves it during the work after a recording: the transcript unfinished and stopped, no summary, none to come by itself
  s.store.updateMeeting(id, { state: 'done', transcriptionPending: true, transcriptionState: 'stopped', summaryManual: true })
  s.store.setNotes(id, { enhanced: null, edited: false })
  expect(await handler(s.deps)(id)).toEqual({ id })
  const recording = s.store.meeting(id)!
  expect(recording).toMatchObject({ state: 'recording', transcriptionPending: true, transcriptionDeferred: true })
  // the stop was of that pass, not of the meeting: the note is no longer "stopped", and its summary is written as the setting says
  expect(recording.transcriptionState ?? null).toBeNull()
  expect(recording.summaryManual ?? false).toBe(false)
  expect(s.store.segments(id).map(x => x.text)).toEqual(['First decision.'])
  expect(s.transcribe).not.toHaveBeenCalled()
  s.transcribe.mockImplementationOnce(async (_id, _tracks, options) => {
    expect(options.fromMs).toEqual({ them: 1000 })
    s.store.addSegments([line(id, 1000, 'The words Stop left unread.'), line(id, 2000, 'Resumed decision.')])
    return true
  })
  stopMeeting(id)
  await vi.waitFor(() => expect(s.summarize).toHaveBeenCalledExactlyOnceWith(id))
  await vi.waitFor(() => expect(s.notes.view(id).status).toBe('done'))
  expect(s.transcribe).toHaveBeenCalledOnce()
  expect(s.store.meeting(id)?.transcriptionPending ?? false).toBe(false)
  const prompts = s.chat.mock.calls.map(([prompt]) => prompt).filter(prompt => !prompt.startsWith(FOLLOW_UP_HEAD) && !prompt.startsWith(gistPrompt))
  expect(prompts).toHaveLength(1)
  for (const said of ['First decision.', 'The words Stop left unread.', 'Resumed decision.']) expect(prompts[0]).toContain(said)
})

it('a Stop-transcript click racing Resume cannot reject or restart the held job', async () => {
  const s = setup(), { id } = s.m
  s.store.updateMeeting(id, { transcriptionDeferred: true, transcriptionPending: true })
  let finish!: () => void
  s.transcribe.mockImplementationOnce(async (_id, _tracks, options) => {
    await new Promise<void>(resolve => { finish = resolve; options.signal.addEventListener('abort', resolve, { once: true }) })
    return false
  })
  await s.jobs.start(id); await vi.waitFor(() => expect(s.transcribe).toHaveBeenCalledOnce())
  try {
    const pending = handler(s.deps)(id)
    s.jobs.stop(id)
    expect(await pending).toEqual({ id })
    expect(s.store.meeting(id)?.state).toBe('recording')
    expect(s.transcribe).toHaveBeenCalledOnce()
  } finally { finish() }
})

it('Resume cancels the finishing live transcript before waiting for it', async () => {
  const s = setup(), { id } = s.m
  let finish!: () => void
  const tail = new Promise<void>(resolve => { finish = resolve })
  s.deps.transcriptFinished.mockImplementation(() => tail)
  s.cancelTranscript.mockImplementation(async () => { finish() })
  const pending = handler(s.deps)(id)
  try { await vi.waitFor(() => expect(s.cancelTranscript).toHaveBeenCalledExactlyOnceWith(id)) }
  finally { finish(); await pending }
  expect(s.store.meeting(id)?.state).toBe('recording')
})

it('a failed append keeps notes and transcript and releases suspended work for retry', async () => {
  const s = setup(), { id } = s.m
  const before = s.store.notes(id), lines = s.store.segments(id)
  s.prepareAppend.mockRejectedValueOnce(new Error('Synthetic audio inspection failure'))
  const resume = handler(s.deps)
  expect(await resume(id)).toEqual({ error: 'failed' })
  expect(s.store.meeting(id)?.state).toBe('stopped')
  expect(s.store.notes(id)).toEqual(before)
  expect(s.store.segments(id)).toEqual(lines)
  expect(await resume(id)).toEqual({ id })
})


it.each(['after-call', 'manual'] as const)('Resume aborts a streaming summary and next Stop respects %s summary timing', async summaryTiming => {
  const s = setup({ summaryTiming }), { id } = s.m
  const before = s.store.notes(id)
  let finish!: () => void
  s.chat.mockImplementationOnce(async (_prompt, token) => {
    token('Obsolete partial summary.')
    await new Promise<void>(resolve => { finish = resolve })
    return 'Obsolete complete summary.'
  })
  const writing = s.notes.writeAgain(id)
  await vi.waitFor(() => expect(s.notes.view(id).status).toBe('writing'))
  const pending = handler(s.deps)(id)
  expect(s.signals[0].aborted).toBe(true)
  finish(); await writing
  expect(await pending).toEqual({ id })
  expect(s.store.notes(id)).toEqual(before)
  expect(s.notes.view(id).status).not.toBe('writing')
  s.chat.mockClear()
  s.store.addSegments([line(id, 2000, 'Resumed decision.')])
  stopMeeting(id)
  await s.notes.written(id)
  if (summaryTiming === 'manual') {
    expect(s.chat).not.toHaveBeenCalled()
    expect(s.store.notes(id)).toEqual(before)
    return
  }
  const prompts = s.chat.mock.calls.filter(([prompt]) => !prompt.startsWith(FOLLOW_UP_HEAD) && !prompt.startsWith(gistPrompt))
  expect(prompts).toHaveLength(1)
  expect(prompts[0][0]).toContain('First decision.')
  expect(prompts[0][0]).toContain('Resumed decision.')
  expect(s.store.notes(id).mine).toBe(before.mine)
})

it.each(['queued', 'waiting-model', 'waiting-recording'] as const)('Resume clears a %s saved job without starting it during recording', async transcriptionState => {
  const s = setup(), { id } = s.m
  s.store.updateMeeting(id, { transcriptionPending: true, transcriptionState })
  expect(await handler(s.deps)(id)).toEqual({ id })
  await s.jobs.pump()
  expect(s.transcribe).not.toHaveBeenCalled()
  expect(s.store.meeting(id)).toMatchObject({ state: 'recording', transcriptionDeferred: true })
  expect(transcriptionBusy(s.store.meeting(id)?.transcriptionState)).toBe(false)
})


it('a timed-out preparation cannot cancel a later recording when old audio finally settles', async () => {
  const s = setup(), { id } = s.m
  let finish!: () => void, deadline!: () => void
  const audio = new Promise<void>(resolve => { finish = resolve })
  const resume = handler({ ...s.deps, recordingFinished: () => audio,
    setTimeout: (fn: () => void) => { deadline = fn; return 1 }, clearTimeout: () => {} })
  const pending = resume(id)
  deadline()
  expect(await pending).toEqual({ error: 'failed' })
  finish()
  for (let i = 0; i < 6; i++) await Promise.resolve()
  expect(s.cancelTranscript).not.toHaveBeenCalled()
  expect(s.prepareAppend).not.toHaveBeenCalled()
})

const timings = (['live', 'after-call', 'manual'] as const).flatMap(transcriptionTiming =>
  (['after-call', 'manual'] as const).map(summaryTiming => ({ transcriptionTiming, summaryTiming })))

it.each(timings)('after cancelling for Resume, Stop respects $transcriptionTiming transcript / $summaryTiming summary timing', async settings => {
  const s = setup(settings), { id } = s.m
  const before = s.store.notes(id)
  s.store.updateMeeting(id, { transcriptionPending: true })
  s.transcribe.mockImplementationOnce(async (_id, _tracks, options) => {
    await new Promise<void>(resolve => options.signal.addEventListener('abort', () => resolve(), { once: true }))
    return false
  })
  await s.jobs.start(id)
  await vi.waitFor(() => expect(s.transcribe).toHaveBeenCalledOnce())
  expect(await handler(s.deps)(id)).toEqual({ id })
  expect(s.jobs.owns(id)).toBe(false)
  expect(transcriptionBusy(s.store.meeting(id)?.transcriptionState)).toBe(false)
  s.transcribe.mockClear()
  s.transcribe.mockImplementation(async (_id, _tracks, options) => {
    expect(options.fromMs).toEqual({ them: 1000 })
    s.store.addSegments([line(id, 1000, 'Previously unfinished words.'), line(id, 2000, 'Resumed decision.')])
    return true
  })
  stopMeeting(id)
  await s.jobs.pump()
  await s.notes.written(id)
  if (settings.transcriptionTiming === 'manual') {
    expect(s.transcribe).not.toHaveBeenCalled()
    expect(s.summarize).not.toHaveBeenCalled()
    expect(s.chat).not.toHaveBeenCalled()
    expect(s.store.notes(id)).toEqual(before)
    expect(s.store.meeting(id)).toMatchObject({ transcriptionPending: true, transcriptionState: 'manual' })
    return
  }
  await vi.waitFor(() => expect(s.store.meeting(id)?.transcriptionState).toBe('done'))
  expect(s.transcribe).toHaveBeenCalledOnce()
  if (settings.summaryTiming === 'manual') {
    expect(s.summarize).not.toHaveBeenCalled()
    expect(s.chat).not.toHaveBeenCalled()
    expect(s.store.notes(id)).toEqual(before)
  } else {
    await vi.waitFor(() => expect(s.notes.view(id).status).toBe('done'))
    expect(s.summarize).toHaveBeenCalledExactlyOnceWith(id)
    const prompts = s.chat.mock.calls.filter(([prompt]) => !prompt.startsWith(FOLLOW_UP_HEAD) && !prompt.startsWith(gistPrompt))
    expect(prompts).toHaveLength(1)
    for (const text of ['First decision.', 'Previously unfinished words.', 'Resumed decision.']) expect(prompts[0][0]).toContain(text)
  }
})
