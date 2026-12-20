import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { activeMeeting, initMeetings, onMeetingStart, onMeetingStop, onMeetingStopSaved, startMeeting, stopMeeting } from '../src/main/meeting'
import { Capture, encodeFrame, hookCapture, onCaptureStart, recordingFinished, type CaptureProc } from '../src/main/capture'
import { hookTranscription, settleTranscription, stopTranscript, stopTranscriptionServer, transcribeRecorded, transcribing, transcriptFinished, transcriptOpen } from '../src/main/asr'
import type { Chunk } from '../src/main/asr/chunker'
import type { Line } from '../src/main/asr/transcribe'
import { hookCallNames, type WatchLine } from '../src/main/callNames'
import type { AxNode } from '../src/main/callNames/parse'
import { createFinishingPass, stoppedAfterRecording } from '../src/main/finishingPass'
import { hookNotes } from '../src/main/notes'
import { FOLLOW_UP_HEAD } from '../src/main/notes/enhance'
import { gistPrompt } from '../src/main/notes/gist'
import { createQueue } from '../src/main/notes/queue'
import { hookReadAhead } from '../src/main/notes/readAhead'
import { createSavedTranscriptions } from '../src/main/savedTranscription'
import { openStore, type Store } from '../src/main/store'
import { hookVoices, type TellApart } from '../src/main/voices'
import { meetingStatus } from '../src/shared/meetingStatus'
import { noteTranscriptNotice } from '../src/renderer/src/components/Transcription'
import { rewriteNote } from '../src/main/ipcArgs'
import { isSpoken } from '../src/shared/spoken'
import { transcriptionBusy } from '../src/shared/transcription'
import type { NoteView } from '../src/shared/types'

// What the window's buttons reach, as the main process has it: Continue transcription and Stop on a saved recording
// (transcript:run, transcript:stop) and Generate summary (notes:write-again), run here without starting the app.
const main = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8')
const part = (from: string, to: string) => {
  const begin = main.indexOf(from), end = main.indexOf(to, begin)
  if (begin < 0 || end < 0) throw new Error(`main/index.ts no longer has ${from}`)
  return main.slice(begin, end)
}
const HANDLERS = transpileModule(
  part("  ipcMain.handle('transcript:run',", "  ipcMain.handle('meetings:resume',") + part('  const writeAgain = (id: unknown, note: unknown): boolean => {', "  app.on('will-quit', () => { void notes.stopGists()"),
  { compilerOptions: { target: ScriptTarget.ES2022, module: ModuleKind.ESNext } }).outputText
function windowHandlers(deps: Record<string, unknown>) {
  const made = new Map<string, (event: unknown, ...args: unknown[]) => unknown>(), sender = {}
  new Function(...Object.keys(deps), 'win', 'ipcMain', HANDLERS)(...Object.values(deps), { webContents: sender }, { handle: (name: string, fn: (event: unknown, ...args: unknown[]) => unknown) => made.set(name, fn) })
  return (name: string, ...args: unknown[]) => made.get(name)!({ sender }, ...args)
}

// the echo canceller has its own tests (aec.test.ts); here it would only slow the audio down
vi.mock('../src/main/asr/aec3', () => ({ loadAec3: async () => {}, aec3: vi.fn(() => null) }))

const RATE = 16000
/** the apps a test started: each is taken down before the next one starts (their hooks are the process's own) */
const running: Array<() => Promise<void>> = []
const dirs: string[] = []
afterEach(async () => {
  for (const dispose of running.splice(0)) await dispose()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})
const until = (check: () => void) => vi.waitFor(check, { timeout: 5000, interval: 5 })
const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms))

/** A meeting: when a phrase (1 s of sound, then quiet) starts on each side, in seconds, and who the call app shows talking */
type Script = {
  said: { them: number[]; me: number[] }
  lengthS: number
  talking: Array<[fromS: number, who?: string]>
  /** read at once while it records; from here on a reading waits (the words still being read when the recording stops) */
  tailFromMs: number
  /** only this side's readings wait (the other side is read to its end before the recording stops) */
  tailOf?: 'me' | 'them'
  /** no headphones: the other side comes out of the speakers into the mic, this much quieter */
  echo?: number
}
/** a call with headphones. Riley, nobody, Priya, nobody, Riley: the lines at 10 and 19 have no name from the call */
const CALL: Script = {
  said: { them: [1, 4, 7, 10, 13, 16, 19, 22], me: [25, 28] }, lengthS: 31, tailFromMs: 15_000,
  talking: [[0, 'Riley Okafor'], [8.5], [11.5, 'Priya Nair'], [17.5], [20.5, 'Riley Okafor']],
}

const sound = (script: Script, track: 'me' | 'them') => {
  const all = new Float32Array(script.lengthS * RATE)
  const voice = (at: number, gain: number, freq: number) => { for (let i = 0; i < RATE; i++) all[at * RATE + i] += gain * Math.sin(i / freq) * (0.6 + 0.4 * Math.sin(i / 900)) }
  for (const at of script.said[track]) voice(at, 0.3, track === 'me' ? 7 : 10)
  // their voice from the speakers, 40 ms later
  if (track === 'me' && script.echo) { const theirs = sound(script, 'them'), late = 0.04 * RATE; for (let i = late; i < all.length; i++) all[i] += script.echo * theirs[i - late] }
  return all
}

/** a stand-in recorder process: frames go in through `out`, it exits when asked to stop */
function recorder(script: Script) {
  const ev = new EventEmitter(), out = new PassThrough(), stdin = new PassThrough()
  stdin.on('data', (d: Buffer) => { if (d.toString().includes('stop')) setImmediate(() => ev.emit('exit', 0, null)) })
  const proc: CaptureProc = { stdout: out, stdin, on: (e, fn) => { ev.on(e, fn); return proc }, kill: () => { ev.emit('exit', null, 'SIGKILL'); return true } }
  return { proc, play() {
    const tracks = { me: sound(script, 'me'), them: sound(script, 'them') }
    for (let i = 0; i < script.lengthS * RATE; i += 1600) for (const track of ['them', 'me'] as const) out.write(encodeFrame({ t: 'pcm', track, ms: i / 16, samples: tracks[track].subarray(i, i + 1600) }))
  } }
}

/** Zoom's meeting window with these tiles; the talking one marked */
const zoom = (t: number, talking?: string): WatchLine => ({
  t, app: 'us.zoom.xos', windows: [{ id: 'zm.meeting.window.main', tree: { r: 'AXWindow', k: ['Riley Okafor', 'Priya Nair'].map((p): AxNode => ({ r: 'AXTabGroup', d: `${p}, Computer audio unmuted${p === talking ? ', Active speaker' : ''}` })) } }],
})

type Gate = { wait: Promise<void>; open: () => void }
const gate = (): Gate => { let open!: () => void; const wait = new Promise<void>((r) => { open = r }); return { wait, open } }

/**
 * The app's own pieces, joined as main/index.ts joins them: recorder, live transcript, the call's names, the voices,
 * the notes, the saved-recording queue and the stop of what follows a recording. Only the models are stand-ins.
 */
function app(o: {
  reopen?: { dir: string; id: string }
  script?: Script; timing?: 'live' | 'after-call'; summaryTiming?: 'manual' | 'after-call'
  onSpeakersSaved?: () => void; onWhole?: () => void
  holdVoices?: boolean; holdSummary?: boolean; holdReadAhead?: boolean; voicesOff?: boolean
} = {}) {
  const script = o.script ?? CALL
  async function* saved(track: 'me' | 'them') { yield sound(script, track) }
  const cleanup: Array<() => unknown> = []
  let disposed = false
  const dispose = async () => {
    if (disposed) return
    disposed = true
    for (const clean of cleanup.splice(0).reverse()) await clean()
    await settleTranscription(2000); stopTranscriptionServer()
  }
  running.push(dispose)
  const dir = o.reopen?.dir ?? mkdtempSync(join(tmpdir(), 'yogurt-finishing-'))
  if (!o.reopen) dirs.push(dir)
  const store = openStore(join(dir, 'yogurt.db'))
  cleanup.push(() => store.close())
  initMeetings(store, () => ({ transcriptionTiming: o.timing ?? 'live', summaryTiming: o.summaryTiming }))
  const T0 = 1_000_000, clock = () => T0 + script.lengthS * 1000
  let proc = recorder(script)
  hookCapture({ dirOf: () => join(dir, 'audio'), onStart: (fn) => cleanup.push(onMeetingStart(fn)), onStop: (fn) => cleanup.push(onMeetingStop(fn)), stopMeeting, start: () => new Capture(proc.proc), join: async () => {} })

  // the speech model: one line a phrase, on the second it starts; the tail waits until let go
  const tail = gate(), reads: string[] = []
  let tailWaits = true, waitingReads = 0
  const read = async (c: Chunk, _heard?: unknown, opts?: { partial?: boolean }): Promise<Line[]> => {
    if (opts?.partial) return []
    const at = Math.round(c.startMs / 1000) * 1000
    reads.push(`${c.track}@${at / 1000}`)
    if (tailWaits && at >= script.tailFromMs && (!script.tailOf || script.tailOf === c.track)) { waitingReads++; await tail.wait }
    return [{ track: c.track, startMs: at, endMs: at + 900, text: `These are the eight words said at ${at / 1000}.` }]
  }
  // the store as the live transcript sees it: a test can step in at the moment the transcript is declared whole
  const transcriptStore = new Proxy(store, { get: (target, key) => key === 'updateMeeting'
    ? (id: string, patch: Parameters<Store['updateMeeting']>[1]) => { if (patch.transcriptionPending === false) o.onWhole?.(); target.updateMeeting(id, patch) }
    : Reflect.get(target, key).bind?.(target) ?? Reflect.get(target, key) })
  // where the mic without the other side's echo is kept for listening back, for a meeting that had echo
  const kept = (of: string) => join(dir, 'kept', of)
  cleanup.push(hookTranscription({ store: transcriptStore, modelPath: () => '/model.bin', send: () => {}, warn: () => {}, holdMs: 0, transcriber: read, pidFile: undefined,
    meetingDir: (of) => { mkdirSync(kept(of), { recursive: true }); return kept(of) },
    nameOf: (id, a, b) => callNames.nameFor(id, a, b), queued: () => { void jobs.pump() } }))

  // the call app, read while it records
  let emit!: (l: WatchLine) => void
  const namesStore = new Proxy(store, { get: (target, key) => key === 'saveRecordingSpeakers'
    ? (...a: Parameters<Store['saveRecordingSpeakers']>) => { target.saveRecordingSpeakers(...a); o.onSpeakersSaved?.() }
    : Reflect.get(target, key).bind?.(target) ?? Reflect.get(target, key) })
  const callNames = hookCallNames({ store: namesStore, myNames: () => ['Alex Morgan'], transcribed: async (id) => { await recordingFinished(id); await transcriptFinished(id) },
    changed: () => {}, log: () => {}, now: clock, every: () => {}, watch: (_ids, onLine) => { emit = onLine; return { stop() {} } }, micPids: () => [],
    onStart: (fn) => cleanup.push(onMeetingStart(fn)), onStop: (fn) => cleanup.push(onMeetingStop(fn)), onCapture: (fn) => cleanup.push(onCaptureStart(fn)), onBind: () => {} })

  let dictating = false
  const queue = createQueue({ recording: () => !!activeMeeting(), smallMac: false, dictating: () => dictating, heldAfterMs: 20 })
  // the voice model: a line the call gave no name, said before the tail, is Priya's by her voice; it can be made to take its time
  const voicesHeld = gate(), told: AbortSignal[] = []
  const tellApart: TellApart = async (request, signal) => {
    told.push(signal)
    if (o.holdVoices) await Promise.race([voicesHeld.wait, new Promise<never>((_r, reject) => signal.addEventListener('abort', () => reject(new Error('stopped'))))])
    return { turns: [], voices: 0, named: request.spans.flatMap((s, i) => (request.names?.[i] === null && s.startMs < script.tailFromMs ? [{ ...s, name: 'Priya Nair', was: null }] : [])) }
  }
  const passed = new Map<string, number>()
  const voices = hookVoices({ store, queue, on: () => !o.voicesOff, model: () => '/voices.onnx', myNames: () => ['Alex Morgan'], trackFile: () => '/them.m4a', helper: () => '/helper', tellApart,
    passed: { version: (id) => passed.get(id), add: (id, v) => { passed.set(id, v) } }, changed: () => {}, after: (id) => callNames.fill(id), log: () => {},
    meetings: () => store.finishedIds(1000), stopped: (id) => store.meeting(id)?.transcriptionState === 'stopped' })
  cleanup.push(onMeetingStopSaved((m) => { void recordingFinished(m.id).then(() => transcriptFinished(m.id)).then(() => callNames.finished(m.id)).then(() => voices.run(m.id)) }))

  // the notes model: says what it was asked to write from
  const prompts: string[] = [], views: NoteView[] = [], summaryHeld = gate()
  const chat = (signal?: AbortSignal) => async (prompt: string, token: (text: string) => void) => {
    if (prompt.startsWith(FOLLOW_UP_HEAD) || prompt.startsWith(gistPrompt)) return 'NONE'
    prompts.push(prompt)
    if (o.holdSummary) await Promise.race([summaryHeld.wait, new Promise<never>((_r, reject) => signal?.addEventListener('abort', () => reject(new Error('stopped'))))])
    const text = '## Plan\n- Ship it.\n## Next steps\n- **Riley:** Send it.'
    token(text); return text
  }
  // and reads a finished meeting's transcript ahead of its summary; that can be made to take its time too
  const readAhead: AbortSignal[] = [], readAheadHeld = gate()
  const model = { llm: async (signal?: AbortSignal) => ({ contextSize: 32_000, count: async (texts: string[]) => texts.map(() => 1), chat: chat(signal),
    readAhead: async (_text: string, stop?: AbortSignal) => {
      if (stop) readAhead.push(stop)
      if (o.holdReadAhead) await Promise.race([readAheadHeld.wait, new Promise<never>((_r, reject) => stop?.addEventListener('abort', () => reject(new Error('stopped'))))])
    } }) }
  hookReadAhead({ store, queue, model, live: () => true, backlogMs: () => 0, language: () => 'en', transcribed: async (id) => { await recordingFinished(id); await transcriptFinished(id) },
    every: () => () => {}, onStart: (fn) => cleanup.push(onMeetingStart(fn)), onStop: (fn) => cleanup.push(onMeetingStop(fn)) })
  const notes = hookNotes({ store, queue, model,
    transcribed: async (id) => { await recordingFinished(id); await transcriptFinished(id) }, named: (id) => callNames.finished(id), voiced: (id) => voices.forSummary(id), voicesPending: voices.pending,
    stopFinishing: (id, transcriptOnly) => pass.stop(id, transcriptOnly), language: () => 'en', onStop: (fn) => cleanup.push(onMeetingStopSaved(fn)), send: (v) => views.push(v), changed: () => {} })

  const jobs = createSavedTranscriptions({ store, ready: () => true, recording: () => !!activeMeeting(), live: transcriptOpen,
    tracks: async (id) => { await recordingFinished(id); return { me: saved('me'), them: saved('them') } },
    transcribe: async (id, tracks, options) => { await callNames.finished(id); return transcribeRecorded(id, tracks, undefined, { ...options, nameOf: callNames.savedNames(id) }) },
    changed: () => {}, transcribed: (id) => { if (!pass.transcribed(id)) void voices.run(id) },
    summarize: (id) => { void voices.forSummary(id).then(() => notes.writeAgain(id)) } })
  cleanup.push(async () => { tailWaits = false; tail.open(); voicesHeld.open(); summaryHeld.open(); readAheadHeld.open(); const on = activeMeeting(); if (on) { stopMeeting(on.id); await recordingFinished(on.id) } jobs.shutdown(); await until(() => expect(transcribing()).toBe(false)) })
  cleanup.push(onMeetingStart((m) => { store.clearTranscriptionState(m.id); jobs.pause(); queue.recordingChanged() }))
  cleanup.push(onMeetingStopSaved((m) => { queue.recordingChanged(); void recordingFinished(m.id).then(() => transcriptFinished(m.id)).then(() => jobs.resume()) }))

  const pass = createFinishingPass({ store, recorded: recordingFinished, named: (id) => callNames.finished(id), voices,
    stopTranscript: async (id) => { jobs.stop(id); await stopTranscript(id) }, transcribe: (id) => jobs.start(id),
    finish: (id, voiced, summary) => notes.finishOff(id, voiced, summary), changed: () => {} })
  cleanup.push(onMeetingStart((m) => pass.forget(m.id)))

  const call = windowHandlers({ store, notes, savedTranscriptions: jobs, finishingPass: pass, uploads: { preparing: () => undefined }, stopSavePending: () => false,
    isId: (x: unknown) => typeof x === 'string', known: (x: unknown) => typeof x === 'string' && !!store.meeting(x), canReread: () => true, transcriptionBusy, isSpoken, rewriteNote })

  /** a meeting recorded from its first word to its last, the call app read all the way */
  const record = () => {
    const m = startMeeting({ title: 'Planning', app: 'Zoom', event: null })
    for (let at = 0; at < script.lengthS * 1000; at += 500) emit(zoom(T0 + at, [...script.talking].reverse().find(([from]) => from * 1000 <= at)?.[1]))
    proc.play()
    return m.id
  }
  const id = o.reopen?.id ?? record()

  return {
    dispose, dir, store, id, notes, jobs, queue, voices, pass, reads, prompts, views, told, tail, voicesHeld, summaryHeld, readAhead, readAheadHeld,
    waitingReads: () => waitingReads,
    setDictating(on: boolean) { dictating = on; queue.dictationChanged() },
    /** the next meeting, recorded after the first has stopped */
    recordAnother() { proc = recorder(script); return record() },
    /** the words said before the tail are read, then Stop recording: the rest is the pass that finishes the meeting off */
    async stopRecording() {
      await until(() => expect(waitingReads).toBeGreaterThan(0))
      await until(() => expect(store.segments(id, { hidden: true }).filter((s) => s.track === 'them')).toHaveLength(script.said.them.filter((at) => script.tailOf === 'me' || at * 1000 < script.tailFromMs).length))
      stopMeeting(id)
      expect(notes.status(id)).toBe('transcribing')
    },
    /** from here on the speech model answers at once */
    letTailGo() { tailWaits = false; tail.open() },
    /** Continue transcription in the note */
    continueTranscription: (of = id) => call('transcript:run', of, false) as Promise<boolean>,
    /** Transcribe again in the note's menu: the whole recording, read afresh */
    transcribeAgain: (of = id) => call('transcript:run', of, true) as Promise<boolean>,
    /** Stop on the pill while a saved recording is transcribed */
    stopTranscription: (of = id) => call('transcript:stop', of) as Promise<void>,
    /** Generate summary in the note */
    generateSummary: (of = id) => { void call('notes:write-again', of) },
    /** nothing of the meeting waits or runs any more */
    async settled(of = id) {
      await until(() => { expect(transcribing()).toBe(false); expect(queue.busy()).toBe(false); expect(jobs.owns(of)).toBe(false) })
      await voices.settled(of); await notes.written(of); await tick()
      await until(() => { expect(transcribing()).toBe(false); expect(queue.busy()).toBe(false) })
    },
    /** the transcript as the note shows it, and what else the pass leaves behind */
    result(of = id) {
      const id = of, meeting = store.meeting(id)!
      return {
        lines: store.segments(id, { hidden: true }).map((s) => `${s.track} ${s.startMs}-${s.endMs} ${s.speaker ?? 'nobody'}: ${s.text}${s.hidden ? ' (hidden)' : ''}`),
        /** the words alone: who said a line may still be worked out */
        words: store.segments(id, { hidden: true }).map((s) => `${s.track} ${s.startMs}-${s.endMs}: ${s.text}`),
        people: meeting.attendees.map((a) => a.name).sort(),
        readings: store.recordingSpeakers(id).length,
        whole: !meeting.transcriptionPending,
        /** the size of the mic's copy without echo (none: 0) */
        micWithoutEcho: existsSync(join(kept(id), 'me-clean.wav')) ? statSync(join(kept(id), 'me-clean.wav')).size : 0,
      }
    },
    /** what the note and its row in Meetings show */
    shown(of = id) {
      const id = of, meeting = store.meeting(id)!
      const notice = noteTranscriptNotice(meeting, { recording: false, hasAudio: true, hasTranscript: store.segments(id).length > 0, run: () => {}, upload: () => {} })
      return {
        row: meetingStatus({ ...meeting, summaryStatus: notes.status(id), summaryHeld: notes.held(id) })?.label,
        notice: notice?.kind === 'transcribe' ? notice.state : notice?.kind,
        summary: notes.view(id).status,
      }
    },
  }
}

/** the meeting recorded and left alone: what every stopped and continued one must end up as */
async function uninterrupted(script?: Script) {
  const a = app({ script })
  await a.stopRecording()
  a.letTailGo()
  await until(() => expect(a.prompts).toHaveLength(1))
  await a.settled()
  const whole = { result: a.result(), prompt: a.prompts[0], reads: [...a.reads] }
  await a.dispose()
  return whole
}

describe('a meeting left alone after Stop recording', () => {
  it('reads the tail, names every line from the call and by voice, and writes its summary', async () => {
    const { result, reads } = await uninterrupted()
    expect(result.lines).toEqual([
      'them 1000-1900 Riley Okafor: These are the eight words said at 1.',
      'them 4000-4900 Riley Okafor: These are the eight words said at 4.',
      'them 7000-7900 Riley Okafor: These are the eight words said at 7.',
      // no name from the call: Priya's by her voice
      'them 10000-10900 Priya Nair: These are the eight words said at 10.',
      'them 13000-13900 Priya Nair: These are the eight words said at 13.',
      'them 16000-16900 Priya Nair: These are the eight words said at 16.',
      // no name from the call or by voice: the last speaker's
      'them 19000-19900 Priya Nair: These are the eight words said at 19.',
      'them 22000-22900 Riley Okafor: These are the eight words said at 22.',
      'me 25000-25900 me: These are the eight words said at 25.',
      'me 28000-28900 me: These are the eight words said at 28.',
    ])
    expect(result).toMatchObject({ people: ['Priya Nair', 'Riley Okafor'], whole: true })
    // each phrase read once
    expect([...reads].sort()).toEqual([...new Set(reads)].sort())
  })
})

type App = ReturnType<typeof app>
/** each stage of what follows Stop recording, and a Stop pressed in the middle of it */
const STAGES: Record<string, { make: (stop: () => void, script?: Script) => App; reach: (a: App, pressed: () => boolean) => Promise<void> }> = {
  'while the last words are read': {
    make: (_stop, script) => app({ script }),
    reach: async (a) => { await a.stopRecording() },
  },
  'as the transcript is swept and declared whole': {
    make: (stop, script) => app({ script, onWhole: stop }),
    reach: async (a, pressed) => { await a.stopRecording(); a.letTailGo(); await until(() => expect(pressed()).toBe(true)) },
  },
  "while the call's names are worked out": {
    make: (stop, script) => app({ script, onSpeakersSaved: stop }),
    reach: async (a, pressed) => { await a.stopRecording(); a.letTailGo(); await until(() => expect(pressed()).toBe(true)) },
  },
  'while the voices are told apart': {
    make: (_stop, script) => app({ script, holdVoices: true }),
    reach: async (a) => { await a.stopRecording(); a.letTailGo(); await until(() => expect(a.told).toHaveLength(1)) },
  },
}

/** the meeting recorded, and Stop pressed at that stage. Resolves when the stop has settled */
async function stoppedAt(stage: keyof typeof STAGES, script?: Script) {
  let a!: App, stopping: Promise<void> | undefined
  // a stop from inside a stage's own step (the moment its last write is made) is the worst-timed one there is
  const { make, reach } = STAGES[stage]
  a = make(() => { stopping ??= a.notes.stop(a.id) }, script)
  await reach(a, () => !!stopping)
  const before = a.result().words
  await (stopping ??= a.notes.stop(a.id))
  return { a, before }
}

describe.each(Object.keys(STAGES))('Stop %s', (stage) => {
  it('stops all of it at once, keeps what was read, and leaves the meeting stopped', async () => {
    const { a, before } = await stoppedAt(stage)
    // nothing is being read, told apart or written, and nothing waits to be
    expect(transcribing()).toBe(false)
    expect(a.queue.busy()).toBe(false)
    expect(a.jobs.owns(a.id)).toBe(false)
    for (const signal of a.told) expect(signal.aborted).toBe(true)
    // the notes model's last read of the transcript, if it had begun, gave way and is not taken up again
    for (const signal of a.readAhead) expect(signal.aborted).toBe(true)
    // every line read before the stop is still there, as it was
    expect(a.result().words).toEqual(expect.arrayContaining(before))
    // the call's readings are kept: the lines still to come are named from them
    expect(a.result().readings).toBeGreaterThan(0)
    expect(a.store.meeting(a.id)).toMatchObject({ state: 'done', transcriptionPending: true, transcriptionState: 'stopped', summaryManual: true })
    expect(stoppedAfterRecording(a.store.meeting(a.id))).toBe(true)
    // as a stopped saved recording shows: Stopped in Meetings, "Continue transcription" in the note, "Generate summary" on its summary
    expect(a.shown()).toEqual({ row: 'Stopped', notice: 'stopped', summary: 'stopped' })

    // the speech model's late answers change nothing, and nothing starts again by itself: not the saved-recording queue,
    // not the summary recovery or the voices catch-up of a launch
    const reads = a.reads.length, lines = a.result().lines, readAhead = a.readAhead.length
    a.letTailGo(); a.voicesHeld.open(); a.readAheadHeld.open()
    await a.jobs.pump(); a.notes.recover(); a.voices.catchUp()
    await tick(60)
    expect(a.reads).toHaveLength(reads)
    expect(a.readAhead).toHaveLength(readAhead)
    expect(a.result().lines).toEqual(lines)
    expect(a.prompts).toEqual([])
    expect(a.queue.busy()).toBe(false)
    expect(a.shown()).toEqual({ row: 'Stopped', notice: 'stopped', summary: 'stopped' })
  })

  it('Continue finishes the transcript and voices, then writes the same summary as an uninterrupted meeting', async () => {
    const whole = await uninterrupted()
    const { a } = await stoppedAt(stage)
    a.letTailGo(); a.voicesHeld.open()
    expect(await a.continueTranscription()).toBe(true)
    await a.settled()
    expect(a.result()).toEqual(whole.result)
    expect(a.prompts).toEqual([whole.prompt])
    expect(a.store.notes(a.id).enhanced).toContain('Ship it.')
    expect(a.shown()).toEqual({ row: undefined, notice: undefined, summary: 'done' })
  })

  it('Generate summary finishes it first, then writes the summary a meeting left alone gets', async () => {
    const whole = await uninterrupted()
    const { a } = await stoppedAt(stage)
    a.letTailGo(); a.voicesHeld.open()
    a.generateSummary()
    // the transcript first: nothing is written from part of it
    expect(a.shown().row).toBe('Transcribing')
    await until(() => expect(a.prompts).toHaveLength(1))
    await a.settled()
    expect(a.prompts).toEqual([whole.prompt])
    expect(a.result()).toEqual(whole.result)
    expect(a.shown()).toEqual({ row: undefined, notice: undefined, summary: 'done' })
  })
})

/** no headphones: everything the other side says is on the mic too, and read there as the same words */
const SPEAKERS: Script = {
  said: { them: Array.from({ length: 19 }, (_, i) => 1 + i * 3), me: [58, 61] }, lengthS: 64, tailFromMs: 45_000,
  talking: [[0, 'Riley Okafor'], [30, 'Priya Nair']], echo: 0.25,
}

describe('a call on the speakers', () => {
  it.each(Object.keys(STAGES))('stopped %s and continued, the mic\'s copies of the other side are hidden as in a meeting left alone', async (stage) => {
    const whole = await uninterrupted(SPEAKERS)
    // the mic heard everything they said: each copy is hidden, the person's own two lines are not
    expect(whole.result.lines.filter((line) => line.startsWith('me') && line.endsWith('(hidden)'))).toHaveLength(SPEAKERS.said.them.length)
    expect(whole.result.lines.filter((line) => line.startsWith('me') && !line.endsWith('(hidden)'))).toHaveLength(SPEAKERS.said.me.length)
    // and the whole mic without their echo is kept for listening back: 16-bit, 16 kHz, the length of the meeting
    expect(whole.result.micWithoutEcho).toBeGreaterThan(SPEAKERS.lengthS * 32_000 * 0.9)
    const { a } = await stoppedAt(stage, SPEAKERS)
    // stopped, that copy is already whole: the recording was over before anything could be stopped
    expect(a.result().micWithoutEcho).toBe(whole.result.micWithoutEcho)
    a.letTailGo(); a.voicesHeld.open()
    expect(await a.continueTranscription()).toBe(true)
    await a.settled()
    expect(a.result()).toEqual(whole.result)
  }, 20_000)

  it('stopped with the other side read to its end and the mic not, the mic\'s copies still find the lines they are copies of', async () => {
    const script: Script = { ...SPEAKERS, tailOf: 'me' }
    const whole = await uninterrupted(script)
    const { a } = await stoppedAt('while the last words are read', script)
    // every line of theirs is in; the mic's last copies and the person's own last words are not
    expect(a.result().lines.filter((line) => line.startsWith('them'))).toHaveLength(script.said.them.length)
    expect(a.result().lines.filter((line) => line.startsWith('me')).length).toBeLessThan(script.said.them.length)
    a.letTailGo()
    expect(await a.continueTranscription()).toBe(true)
    await a.settled()
    expect(a.result()).toEqual(whole.result)
  }, 20_000)
})

describe('what counts as a meeting stopped while it was finished off', () => {
  const stopped = { transcriptionPending: true, transcriptionState: 'stopped' as const, summaryManual: true }
  it('a recorded meeting whose transcription is stopped and whose summary is by hand', () => {
    expect(stoppedAfterRecording(stopped)).toBe(true)
    expect(stoppedAfterRecording({ ...stopped, transcriptionDeferred: false, source: null })).toBe(true)
  })
  it('not a call transcribed afterwards or an uploaded recording, stopped, whatever the summary setting: their summary is written from what there is', () => {
    expect(stoppedAfterRecording({ ...stopped, transcriptionDeferred: true })).toBe(false)
    expect(stoppedAfterRecording({ ...stopped, source: 'audio-file' })).toBe(false)
  })
  it('not one that is waiting, being read, whole, or whose summary still comes by itself', () => {
    for (const transcriptionState of ['queued', 'transcribing', 'done', 'manual', null] as const) expect(stoppedAfterRecording({ ...stopped, transcriptionState })).toBe(false)
    expect(stoppedAfterRecording({ ...stopped, transcriptionPending: false })).toBe(false)
    expect(stoppedAfterRecording({ ...stopped, summaryManual: false })).toBe(false)
    expect(stoppedAfterRecording(undefined)).toBe(false)
  })
})

describe('what Stop does elsewhere is as it was', () => {
  it('Stop while the summary is written stops the summary only: the transcript is whole, and Generate summary writes it', async () => {
    const whole = await uninterrupted()
    const a = app({ holdSummary: true })
    await a.stopRecording(); a.letTailGo()
    await until(() => expect(a.prompts).toHaveLength(1))
    expect(a.shown().row).toBe('Summarizing')
    expect(a.voices.pending(a.id)).toBe(false)
    expect(a.notes.writing()).toBe(true)
    expect(a.notes.view(a.id).draft).toBe('')
    await Promise.all([a.notes.stop(a.id), a.notes.stop(a.id)])
    await a.settled()
    expect(a.notes.writing()).toBe(false)
    expect(a.views.filter(v => v.status === 'stopped')).toHaveLength(1)
    expect(a.result()).toEqual(whole.result)
    const meeting = a.store.meeting(a.id)!
    expect(meeting).toMatchObject({ state: 'done' })
    expect(meeting.transcriptionPending ?? false).toBe(false)
    expect(meeting.transcriptionState ?? null).toBeNull()
    expect(meeting.summaryManual ?? false).toBe(false)
    expect(a.shown()).toEqual({ row: undefined, notice: undefined, summary: 'stopped' })
    a.summaryHeld.open()
    a.generateSummary()
    await until(() => expect(a.prompts).toHaveLength(2))
    await a.settled()
    expect(a.prompts[1]).toBe(whole.prompt)
    expect(a.shown().summary).toBe('done')
  })

  it('Stop while the summary waits its turn behind another meeting\'s drops the notes model\'s last read of the meeting too: the model does not read it later', async () => {
    // voices are not told apart here, so a meeting goes from its last words straight to its summary
    const a = app({ voicesOff: true, holdSummary: true })
    await a.stopRecording(); a.letTailGo()
    await until(() => expect(a.prompts).toHaveLength(1))
    // the next meeting ends while the first one's summary is written: its summary and the model's last read of it wait
    const next = a.recordAnother()
    await until(() => expect(a.store.segments(next)).toHaveLength(10))
    stopMeeting(next)
    await until(() => expect(a.shown(next).row).toBe('Summarizing'))
    const readAhead = a.readAhead.length
    await a.notes.stop(next)
    expect(a.shown(next)).toEqual({ row: undefined, notice: undefined, summary: 'stopped' })
    a.summaryHeld.open()
    await a.settled(); await a.settled(next); await tick(40)
    expect(a.readAhead).toHaveLength(readAhead)
    // the first one's summary was written, the next one's was not; its transcript was whole and stays so
    expect(a.prompts).toHaveLength(1)
    expect(a.store.notes(a.id).enhanced).toContain('Ship it.')
    expect(a.store.notes(next).enhanced).toBeNull()
    expect(a.result(next)).toMatchObject({ whole: true })
    expect(a.result(next).words).toHaveLength(10)
    a.generateSummary(next)
    await until(() => expect(a.prompts).toHaveLength(2))
    await a.settled(next)
    expect(a.shown(next).summary).toBe('done')
  })

  it('Stop on a saved recording being transcribed stops that job; Continue transcription finishes it and its summary follows by itself', async () => {
    // transcribed after the call: the saved-recording queue reads it, the note's Stop is the job's own
    const a = app({ timing: 'after-call' })
    stopMeeting(a.id)
    await until(() => expect(a.waitingReads()).toBeGreaterThan(0))
    expect(a.shown()).toMatchObject({ row: 'Transcribing' })
    await a.stopTranscription()
    await until(() => expect(a.store.meeting(a.id)?.transcriptionState).toBe('stopped'))
    await a.settled()
    const meeting = a.store.meeting(a.id)!
    expect(meeting).toMatchObject({ state: 'stopped', transcriptionPending: true, transcriptionDeferred: true })
    expect(meeting.summaryManual ?? false).toBe(false)
    expect(stoppedAfterRecording(meeting)).toBe(false)
    // the row and the note say what they say for a meeting stopped while it was finished off
    expect(a.shown()).toMatchObject({ row: 'Stopped', notice: 'stopped' })
    a.letTailGo()
    expect(await a.continueTranscription()).toBe(true)
    await until(() => expect(a.prompts).toHaveLength(1))
    await a.settled()
    expect(a.result()).toMatchObject({ whole: true })
    expect(a.result().lines).toHaveLength(10)
    expect(a.shown()).toEqual({ row: undefined, notice: undefined, summary: 'done' })
  })

  it('Generate summary on a stopped saved recording writes from what there is, as before', async () => {
    const a = app({ timing: 'after-call' })
    stopMeeting(a.id)
    await until(() => expect(a.waitingReads()).toBeGreaterThan(0))
    await a.stopTranscription()
    await until(() => expect(a.store.meeting(a.id)?.transcriptionState).toBe('stopped'))
    const lines = a.result().lines
    a.generateSummary()
    await until(() => expect(a.prompts).toHaveLength(1))
    await a.settled()
    expect(a.result().lines).toEqual(lines)
    expect(a.store.meeting(a.id)).toMatchObject({ transcriptionPending: true, transcriptionState: 'stopped' })
  })
})

describe('a meeting stopped while it was finished off', () => {
  it('stays stopped across a relaunch, then Continue carries on through Summarizing even if new meetings are now manual', async () => {
    const whole = await uninterrupted()
    const { a } = await stoppedAt('while the last words are read')
    const lines = a.result().lines
    await a.dispose()

    const reopened = app({ reopen: a, summaryTiming: 'manual', holdVoices: true, holdSummary: true })
    reopened.store.markInterrupted()
    reopened.notes.recover()
    await reopened.voices.catchUp()
    await reopened.jobs.pump()
    await reopened.settled()
    expect(reopened.shown()).toEqual({ row: 'Stopped', notice: 'stopped', summary: 'idle' })
    expect(reopened.result().lines).toEqual(lines)
    expect(reopened.reads).toEqual([])
    expect(reopened.told).toEqual([])
    expect(reopened.prompts).toEqual([])

    reopened.letTailGo()
    expect(await reopened.continueTranscription()).toBe(true)
    await until(() => expect(reopened.told).toHaveLength(1))
    expect(reopened.shown().row).toBe('Transcribing')
    expect(reopened.prompts).toEqual([])
    reopened.voicesHeld.open()
    await until(() => expect(reopened.prompts).toEqual([whole.prompt]))
    expect(reopened.shown().row).toBe('Summarizing')
    await reopened.notes.stop(a.id)
    await reopened.settled()
    expect(reopened.shown()).toEqual({ row: undefined, notice: undefined, summary: 'stopped' })
    expect(reopened.result()).toEqual(whole.result)
    expect(reopened.store.notes(a.id).enhanced).toBeNull()

    const reads = [...reopened.reads]
    reopened.summaryHeld.open()
    reopened.generateSummary()
    await reopened.settled()
    expect(reopened.reads).toEqual(reads)
    expect(reopened.told).toHaveLength(1)
    expect(reopened.prompts).toEqual([whole.prompt, whole.prompt])
    expect(reopened.shown().summary).toBe('done')
  })

  it('a manual summary stays manual after Stop, even when Generate summary was interrupted during voices', async () => {
    const whole = await uninterrupted()
    const a = app({ summaryTiming: 'manual', holdVoices: true })
    await until(() => expect(a.waitingReads()).toBeGreaterThan(0))
    stopMeeting(a.id)
    await a.pass.stop(a.id)
    a.letTailGo()
    a.generateSummary()
    await until(() => expect(a.told).toHaveLength(1))
    await a.notes.stop(a.id)
    a.voicesHeld.open()
    expect(await a.continueTranscription()).toBe(true)
    await a.settled()
    expect(a.result()).toEqual(whole.result)
    expect(a.prompts).toEqual([])
    expect(a.shown()).toEqual({ row: undefined, notice: undefined, summary: 'stopped' })
    a.generateSummary()
    await a.settled()
    expect(a.prompts).toEqual([whole.prompt])
    expect(a.shown().summary).toBe('done')
  })

  it('held up by a dictation it says Waiting, and Stop stops it there too: nothing starts when the dictation ends', async () => {
    const whole = await uninterrupted()
    const a = app()
    await a.stopRecording()
    a.setDictating(true)
    a.letTailGo()
    // the words are in; the voices wait for the dictation
    await until(() => expect(a.notes.held(a.id)).toBe('dictation'))
    expect(a.shown().row).toBe('Waiting')
    expect(a.voices.pending(a.id)).toBe(true)
    await a.notes.stop(a.id)
    expect(a.voices.pending(a.id)).toBe(false)
    expect(a.notes.held(a.id)).toBeUndefined()
    expect(a.shown()).toEqual({ row: 'Stopped', notice: 'stopped', summary: 'stopped' })
    a.setDictating(false)
    await tick(60)
    expect(a.told).toEqual([])
    expect(a.prompts).toEqual([])
    expect(a.queue.busy()).toBe(false)
    expect(a.shown()).toEqual({ row: 'Stopped', notice: 'stopped', summary: 'stopped' })
    expect(await a.continueTranscription()).toBe(true)
    await a.settled()
    expect(a.result()).toEqual(whole.result)
  })

  it('lets the meeting queued behind it go on: that one is finished and summarised, this one stays stopped', async () => {
    const whole = await uninterrupted()
    const a = app({ holdVoices: true })
    await a.stopRecording(); a.letTailGo()
    await until(() => expect(a.told).toHaveLength(1))
    // the next meeting is recorded and stopped while the first one's voices are still told apart
    const next = a.recordAnother()
    await until(() => expect(a.store.segments(next)).toHaveLength(10))
    stopMeeting(next)
    await until(() => expect(a.store.meeting(next)?.transcriptionPending ?? false).toBe(false))
    await tick(40)
    expect(a.told).toHaveLength(1)
    expect(a.shown(next).row).toBe('Transcribing')
    await a.notes.stop(a.id)
    expect(a.told[0].aborted).toBe(true)
    // its own voices and summary now have their turn
    await until(() => expect(a.told).toHaveLength(2))
    a.voicesHeld.open()
    await until(() => expect(a.prompts).toHaveLength(1))
    await a.settled(next)
    expect(a.result(next)).toEqual(whole.result)
    expect(a.prompts).toEqual([whole.prompt])
    expect(a.shown(next)).toEqual({ row: undefined, notice: undefined, summary: 'done' })
    expect(a.told[1].aborted).toBe(false)
    expect(a.shown()).toEqual({ row: 'Stopped', notice: 'stopped', summary: 'stopped' })
    expect(a.store.notes(a.id).enhanced).toBeNull()
  })

  it('continued and stopped again while the rest is read, it is stopped as before; continued once more it ends up as if left alone', async () => {
    const whole = await uninterrupted()
    const { a } = await stoppedAt('while the last words are read')
    const reading = a.waitingReads()
    expect(await a.continueTranscription()).toBe(true)
    await until(() => expect(a.waitingReads()).toBeGreaterThan(reading))
    expect(a.shown().row).toBe('Transcribing')
    await a.stopTranscription()
    await until(() => expect(a.shown()).toEqual({ row: 'Stopped', notice: 'stopped', summary: 'stopped' }))
    await a.settled()
    expect(a.result().whole).toBe(false)
    a.letTailGo()
    expect(await a.continueTranscription()).toBe(true)
    await a.settled()
    expect(a.result()).toEqual(whole.result)
    expect(a.prompts).toEqual([whole.prompt])
  })

  it('continued, then stopped while its voices are told apart, by either Stop: stopped again, and continued it ends up as if left alone', async () => {
    const whole = await uninterrupted()
    for (const press of ['the note', 'the saved recording'] as const) {
      const { a } = await stoppedAt('while the voices are told apart')
      expect(await a.continueTranscription()).toBe(true)
      await until(() => expect(a.told).toHaveLength(2))
      // the rest was read; the note says Transcribing while the voices are told apart
      expect(a.notes.status(a.id)).toBe('transcribing')
      if (press === 'the note') await a.notes.stop(a.id); else await a.stopTranscription()
      expect(a.told[1].aborted).toBe(true)
      await a.settled()
      expect(a.shown()).toEqual({ row: 'Stopped', notice: 'stopped', summary: 'stopped' })
      a.voicesHeld.open()
      expect(await a.continueTranscription()).toBe(true)
      await a.settled()
      expect(a.result()).toEqual(whole.result)
      expect(a.prompts).toEqual([whole.prompt])
      await a.dispose()
    }
  }, 20_000)

  it('Stop during Generate summary preserves the automatic summary for the next Continue', async () => {
    const whole = await uninterrupted()
    const { a } = await stoppedAt('while the last words are read')
    const reading = a.waitingReads()
    a.generateSummary()
    await until(() => expect(a.waitingReads()).toBeGreaterThan(reading))
    await a.stopTranscription()
    await until(() => expect(a.shown()).toMatchObject({ row: 'Stopped', notice: 'stopped' }))
    a.letTailGo()
    expect(await a.continueTranscription()).toBe(true)
    await a.settled()
    expect(a.result()).toEqual(whole.result)
    expect(a.prompts).toEqual([whole.prompt])
    expect(a.shown()).toEqual({ row: undefined, notice: undefined, summary: 'done' })
  })

  it('Generate summary, then Stop, then Transcribe again: the summary that was stopped is not written after all', async () => {
    const { a } = await stoppedAt('while the last words are read')
    const reading = a.waitingReads()
    a.generateSummary()
    await until(() => expect(a.waitingReads()).toBeGreaterThan(reading))
    await a.stopTranscription()
    await until(() => expect(a.shown()).toMatchObject({ row: 'Stopped', notice: 'stopped' }))
    a.letTailGo()
    expect(await a.transcribeAgain()).toBe(true)
    await a.settled()
    expect(a.result()).toMatchObject({ whole: true })
    expect(a.result().words).toHaveLength(10)
    await tick(40)
    expect(a.prompts).toEqual([])
  })

  it('is stopped from the moment Stop is pressed: a quit right then finds it stopped at the next launch, not cut off', async () => {
    const a = app()
    await a.stopRecording()
    const stopping = a.notes.stop(a.id)
    // the recorder is still finishing its files; what a launch would do if the app went down now
    expect(a.store.meeting(a.id)).toMatchObject({ transcriptionPending: true, transcriptionState: 'stopped', summaryManual: true })
    a.store.markInterrupted()
    expect(a.store.untranscribedMeetings()).toEqual([])
    expect(a.shown()).toMatchObject({ row: 'Stopped', notice: 'stopped' })
    a.letTailGo()
    await stopping
    expect(a.shown()).toEqual({ row: 'Stopped', notice: 'stopped', summary: 'stopped' })
  })

  it('Continue transcription pressed in the moment after Stop waits for the stop to be over, then finishes it as if left alone', async () => {
    const whole = await uninterrupted()
    const a = app()
    await a.stopRecording()
    const stopping = a.notes.stop(a.id)
    const continued = a.continueTranscription()
    a.letTailGo()
    expect(await continued).toBe(true)
    await stopping
    await a.settled()
    expect(a.result()).toEqual(whole.result)
    expect(a.prompts).toEqual([whole.prompt])
    expect(a.shown()).toEqual({ row: undefined, notice: undefined, summary: 'done' })
  })

  it('Generate summary pressed in the moment after Stop waits for the stop too, then finishes it and writes the summary', async () => {
    const whole = await uninterrupted()
    const a = app()
    await a.stopRecording()
    const stopping = a.notes.stop(a.id)
    a.generateSummary()
    a.letTailGo()
    await stopping
    await until(() => expect(a.prompts).toHaveLength(1))
    await a.settled()
    expect(a.result()).toEqual(whole.result)
    expect(a.prompts).toEqual([whole.prompt])
  })

  it('stopped while it waits its turn behind another meeting, nothing of it runs when its turn comes; continued, it ends up as if left alone', async () => {
    const whole = await uninterrupted()
    const a = app({ holdVoices: true })
    await a.stopRecording(); a.letTailGo()
    await until(() => expect(a.told).toHaveLength(1))
    // the next meeting ends while the first one's voices are told apart: its voices and the model's last read of it wait
    const next = a.recordAnother()
    await until(() => expect(a.store.segments(next)).toHaveLength(10))
    stopMeeting(next)
    await until(() => expect(a.store.meeting(next)?.transcriptionPending ?? false).toBe(false))
    await tick(40)
    const readAhead = a.readAhead.length
    await a.notes.stop(next)
    expect(a.shown(next)).toEqual({ row: 'Stopped', notice: 'stopped', summary: 'stopped' })
    // the first one is untouched, and is finished and summarised
    expect(a.told[0].aborted).toBe(false)
    a.voicesHeld.open()
    await until(() => expect(a.prompts).toHaveLength(1))
    await a.settled(); await a.settled(next); await tick(40)
    expect(a.result()).toEqual(whole.result)
    expect(a.prompts).toEqual([whole.prompt])
    expect(a.told).toHaveLength(1)
    expect(a.readAhead).toHaveLength(readAhead)
    expect(a.shown(next)).toEqual({ row: 'Stopped', notice: 'stopped', summary: 'stopped' })
    expect(await a.continueTranscription(next)).toBe(true)
    await a.settled(next)
    expect(a.result(next)).toEqual(whole.result)
    expect(a.prompts).toEqual([whole.prompt, whole.prompt])
    expect(a.shown(next).summary).toBe('done')
  })

  it('in the Trash it stays as it is, and restored it can still be continued', async () => {
    const whole = await uninterrupted()
    const { a } = await stoppedAt('while the last words are read')
    a.letTailGo()
    const lines = a.result().lines
    expect(a.store.trashMeeting(a.id)).toBe(true)
    await a.jobs.pump(); a.notes.recover(); a.voices.catchUp()
    expect(await a.continueTranscription()).toBe(false)
    await tick(40)
    expect(a.result().lines).toEqual(lines)
    expect(a.prompts).toEqual([])
    a.store.restoreMeeting(a.id)
    expect(a.shown()).toEqual({ row: 'Stopped', notice: 'stopped', summary: 'stopped' })
    expect(await a.continueTranscription()).toBe(true)
    await a.settled()
    expect(a.result()).toEqual(whole.result)
  })

  it('stays stopped at the next launch, while a meeting whose finishing a quit cut off is picked up and summarised', async () => {
    const { a } = await stoppedAt('while the last words are read')
    a.letTailGo()
    const lines = a.result().lines
    // as a quit in the middle of the same pass leaves a meeting: stopped, its transcript unfinished, no job of its own
    const cut = a.store.createMeeting({ title: 'Cut off', startedAt: Date.now() - 60_000, endedAt: Date.now() - 30_000, eventId: null, app: 'Zoom', attendees: [], state: 'stopped', transcriptionPending: true })
    a.store.addSegments(a.store.segments(a.id).map(({ track, startMs, endMs, text, speaker }) => ({ meetingId: cut.id, track, startMs, endMs, text, speaker })))
    // what a launch does: transcripts cut off are queued, the queue runs, summaries left unwritten are written, voices caught up on
    a.store.markInterrupted()
    expect(a.store.meeting(cut.id)?.transcriptionState).toBe('queued')
    expect(a.store.meeting(a.id)?.transcriptionState).toBe('stopped')
    expect(a.store.untranscribedMeetings().map((m) => m.id)).toEqual([cut.id])
    a.notes.recover(); a.voices.catchUp(); await a.jobs.pump()
    await until(() => expect(a.prompts).toHaveLength(1))
    await a.settled(cut.id)
    expect(a.prompts).toHaveLength(1)
    expect(a.result(cut.id)).toMatchObject({ whole: true })
    expect(a.result(cut.id).words).toHaveLength(10)
    expect(a.store.notes(cut.id).enhanced).toContain('Ship it.')
    // the one the person stopped: not a line more, no summary
    expect(a.result().lines).toEqual(lines)
    expect(a.store.notes(a.id).enhanced).toBeNull()
    expect(a.shown()).toEqual({ row: 'Stopped', notice: 'stopped', summary: 'stopped' })
  })
})
