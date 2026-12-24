import { CANCEL_MODEL, CONTEXT } from '../../shared/engine-protocol'
/**
 * readahead: reading a meeting into the model ahead of what will ask about it (while it is recorded, readAhead.ts; when
 * its Ask opens, chat.ts warm); it comes late, never while a small Mac records, and is never run again.
 * index: chunking and embedding meetings for chat across them (library/indexer.ts); it comes last, never while a
 * meeting records, and gives way to anything else (run again after: what it did stays done).
 * folder: one folder proposal per meeting, with the same priority and recording policy as indexing.
 * gist: a short line for the Meetings list, after all other work and never during recording.
 * voices: telling a finished meeting's speakers apart by voice (voices/). It has a model of its own, so it never waits
 * for the notes model, but it takes its turn here so it never runs next to one, or while a small Mac records.
 */
export type JobKind = 'names' | 'enhance' | 'chat' | 'readahead' | 'index' | 'folder' | 'voices' | 'gist'
/** A job gets a signal: aborted when a recording starts on a small Mac. It is then run again from the start later. */
export type Job = (signal: AbortSignal) => Promise<void>

type Entry = {
  job: Job; kind: JobKind; modelReady?: boolean; meetingId?: string; cancelled?: boolean
  /** put off (later): after the other work */
  late?: boolean
  /** Why a job is queued or paused, when known. Downloads and dictation are reported separately. */
  onWait?: (reason?: 'queued' | 'recording' | 'backlog') => void
  done: Promise<void>; resolve(): void; reject(e: unknown): void
}

/** How long the notes model stays loaded once there is nothing left to do and nothing records (every Mac) */
export const IDLE_UNLOAD_MS = 10 * 60_000
/** Keep live words moving if teardown hangs; capture buffers audio throughout this wait. */
export const SPEECH_RELEASE_WAIT_MS = 5000
/**
 * 24 GB or less: the notes model and a recording don't fit in memory together. A 24 GB Mac reports 24 GiB
 * (25.8 decimal GB), so the line sits halfway to 32 GB rather than on an exact number.
 */
export const isSmallMac = (totalBytes: number): boolean => totalBytes < 28 * 2 ** 30

/**
 * How the notes model shares memory. A small Mac (under 28 GB) froze with whisper-server and the 26B model loaded
 * together: there whisper goes before the model loads, the model loads with half the context (long meetings are written
 * in parts), and it goes a minute after the last job instead of ten.
 */
export function notesMemory(smallMac: boolean): { contextSize: number; idleMs: number; releaseSpeech: boolean } {
  return smallMac ? { contextSize: 16_384, idleMs: 60_000, releaseSpeech: true } : { contextSize: CONTEXT, idleMs: IDLE_UNLOAD_MS, releaseSpeech: false }
}

/** On a bigger Mac, audio waiting for transcription past this stops model work; it starts again under RESUME_MS */
export const BACKLOG_MS = 30_000
export const RESUME_MS = 10_000
/** reading ahead only starts, and goes on, while transcription has this little audio waiting */
export const READ_BACKLOG_MS = 10_000
/** how often a bigger Mac looks at the transcription backlog while there is model work */
const CHECK_MS = 1000
/**
 * A dictation has to last this long before a meeting's work is said to wait for it (heldByDictation): a few words
 * dictated never change what a meeting shows.
 */
export const HELD_AFTER_MS = 1000

/**
 * Every model job, one at a time, in order (a question first: someone is waiting on it). Recording always wins:
 * - on a small Mac nothing runs while a meeting records: a running job is stopped (run again afterwards) and the
 *   model is let go;
 * - on a bigger Mac jobs run during a recording, but when transcription falls more than 30 s behind on a track the
 *   running job is stopped and run again once it has caught up (under 10 s).
 */
export function createQueue(o: {
  recording: () => boolean
  smallMac: boolean
  /** the most audio waiting for transcription on any track, in ms (bigger Macs) */
  backlogMs?: () => number
  /** nothing to do for IDLE_UNLOAD_MS with nothing recording, or a recording started on a small Mac: the model can go */
  onIdle?: () => void | Promise<void>
  /** how long it stays with nothing to do; Infinity: until quit. A function: Settings can change it while Yogurt runs */
  idleMs?: number | (() => number)
  /** a notes model is on the Mac (first run: not until its download lands); nothing runs before */
  modelReady?: () => boolean
  /** someone is dictating: model work waits, so the dictation reads at once (and on a small Mac has the memory) */
  dictating?: () => boolean
  heldAfterMs?: number
}) {
  const waiting: Entry[] = []
  let running: { entry: Entry; abort: AbortController } | undefined
  let idleTimer: NodeJS.Timeout | undefined
  let watch: NodeJS.Timeout | undefined
  let releasing: Promise<void> | undefined
  let speechWait: Promise<void> | undefined
  const release = () => {
    if (!o.onIdle) return
    return releasing ??= Promise.resolve().then(() => o.onIdle?.())
      .catch(e => console.error('letting the notes models go failed', e))
      .finally(() => { releasing = undefined; if (waiting.length) pump() })
  }
  /** a bigger Mac stopped for the backlog: waiting for it to fall under RESUME_MS */
  let yielded = false
  /** the log has said the jobs wait for the first notes model */
  let saidWait = false
  /** deleted meetings: their jobs are dropped, now and later */
  const gone = new Set<string>()

  const backlog = () => o.backlogMs?.() ?? 0
  /** The same gates decide whether a job can run and what to say while it waits. */
  const heldElsewhere = (kind: JobKind, modelReady?: boolean) => {
    if (!modelReady && kind !== 'voices' && o.modelReady && !o.modelReady()) return 'download'
    if ((o.smallMac || kind === 'index' || kind === 'folder' || kind === 'gist') && o.recording()) return 'recording'
    if (o.smallMac) return
    const ms = backlog()
    if (kind === 'readahead' && ms > READ_BACKLOG_MS) return 'backlog'
    if (ms > BACKLOG_MS || (yielded && ms >= RESUME_MS)) return 'backlog'
  }
  const allowed = (kind: JobKind, modelReady?: boolean) => {
    if (o.dictating?.() || (o.smallMac && releasing) || heldElsewhere(kind, modelReady)) return false
    yielded = false
    return true
  }
  /** the dictation has lasted HELD_AFTER_MS */
  let holding = false
  let holdTimer: NodeJS.Timeout | undefined
  /** the meetings' jobs last said to wait for the dictation, as "kind meeting" */
  let held = new Set<string>()
  const holdListeners: Array<(meetingId: string) => void> = []
  /** An interrupted job can take time to wind down before it rejoins the queue. */
  const tellHeld = () => {
    const paused = running?.abort.signal.aborted ? running.entry : undefined
    const pending = paused && !paused.cancelled && !(paused.meetingId && gone.has(paused.meetingId))
      ? [paused, ...waiting] : waiting
    const now = new Set<string>()
    if (holding) {
      for (const e of pending) {
        if (e.meetingId && !heldElsewhere(e.kind, e.modelReady)) now.add(`${e.kind} ${e.meetingId}`)
      }
    }
    const turned = new Set<string>()
    for (const key of [...now, ...held]) if (now.has(key) !== held.has(key)) turned.add(key.slice(key.indexOf(' ') + 1))
    held = now
    // A summary can be behind a different task even for the same meeting.
    for (const entry of pending) {
      if (!entry.onWait) continue
      const reason = heldElsewhere(entry.kind, entry.modelReady)
      const behind = running && !paused
      try { entry.onWait(reason === 'download' ? undefined : reason ?? (behind ? 'queued' : undefined)) }
      catch (e) { console.error('reporting a queued job failed', e) }
    }
    for (const id of turned) for (const fn of holdListeners) {
      try { fn(id) } catch (e) { console.error('saying a meeting waits for a dictation failed', e) }
    }
  }

  // bigger Macs: look at the backlog while there is model work
  const watching = () => {
    const want = !o.smallMac && !!o.backlogMs && (!!running || waiting.length > 0)
    if (want && !watch) watch = setInterval(() => {
      if (running?.entry.kind === 'readahead' && backlog() > READ_BACKLOG_MS) running.abort.abort()
      else if (running && backlog() > BACKLOG_MS) { yielded = true; running.abort.abort() }
      pump()
    }, CHECK_MS)
    if (!want && watch) { clearInterval(watch); watch = undefined }
  }

  // while a meeting records the model stays (a bigger Mac reads ahead with it); stopping arms this again
  const armIdle = () => {
    if (!o.onIdle || idleTimer || o.recording()) return
    const ms = typeof o.idleMs === 'function' ? o.idleMs() : o.idleMs ?? IDLE_UNLOAD_MS
    // kept until quit (a setTimeout of Infinity would fire at once)
    if (!Number.isFinite(ms)) return
    idleTimer = setTimeout(() => { idleTimer = undefined; if (!running && !waiting.length && !o.recording()) void release() }, ms)
  }
  const disarmIdle = () => { if (idleTimer) { clearTimeout(idleTimer); idleTimer = undefined } }

  /** a stopped job starts over later; a stopped read ahead is dropped (the next one reads what is new by then) */
  const again = (e: Entry) => { if (e.cancelled || e.kind === 'readahead' || (e.meetingId && gone.has(e.meetingId))) e.resolve(); else waiting.unshift(e) }

  const pump = () => { start(); tellHeld() }
  const start = () => {
    watching()
    if (running) return
    // a question first (someone is waiting on it), reading ahead only once nothing else can run
    let i = waiting.findIndex((e) => e.kind === 'chat' && allowed(e.kind, e.modelReady))
    if (i === -1) i = waiting.findIndex((e) => !e.late && e.kind !== 'readahead' && e.kind !== 'index' && e.kind !== 'folder' && e.kind !== 'gist' && allowed(e.kind, e.modelReady))
    if (i === -1) i = waiting.findIndex((e) => e.late && e.kind !== 'gist' && allowed(e.kind, e.modelReady))
    if (i === -1) i = waiting.findIndex((e) => e.kind === 'readahead' && allowed(e.kind, e.modelReady))
    if (i === -1) i = waiting.findIndex((e) => (e.kind === 'index' || e.kind === 'folder') && allowed(e.kind, e.modelReady))
    if (i === -1) i = waiting.findIndex((e) => e.kind === 'gist' && allowed(e.kind, e.modelReady))
    if (i === -1) {
      if (!waiting.length) armIdle()
      else if (o.modelReady && !o.modelReady() && !saidWait) { saidWait = true; console.info('NOTES', 'waiting for the notes model to finish downloading') }
      watching(); return
    }
    disarmIdle()
    const [entry] = waiting.splice(i, 1)
    const abort = new AbortController()
    running = { entry, abort }
    void (async () => {
      try {
        await entry.job(abort.signal)
        if (abort.signal.aborted) again(entry)
        else entry.resolve()
      } catch (e) {
        // stopped for a recording or the backlog: it goes back to the front and starts over later
        if (abort.signal.aborted) again(entry)
        else entry.reject(e)
      } finally {
        running = undefined
        pump()
        watching()
      }
    })()
  }

  return {
    /** Only speech loading waits: meeting hooks and audio capture remain synchronous. */
    beforeSpeech(): Promise<void> | undefined {
      if (!o.smallMac) return
      if (speechWait) return speechWait
      let timer: NodeJS.Timeout | undefined
      const cap = new Promise<void>(resolve => { timer = setTimeout(() => {
        console.warn('ASR', `notes models still unloading after ${SPEECH_RELEASE_WAIT_MS} ms; speech loading continues`)
        resolve()
      }, SPEECH_RELEASE_WAIT_MS) })
      return speechWait = Promise.race([release(), cap]).finally(() => { clearTimeout(timer); speechWait = undefined })
    },
    /** meetingId: whose job it is, so deleting the meeting can drop it */
    enqueue(job: Job, kind: JobKind, meetingId?: string, onWait?: Entry['onWait'], options?: { modelReady?: boolean }): Promise<void> {
      let resolve!: () => void, reject!: (e: unknown) => void
      const done = new Promise<void>((yes, no) => { resolve = yes; reject = no })
      // Not while a small Mac records; deleted meetings never receive new work.
      if ((kind === 'readahead' && o.smallMac && o.recording()) || (meetingId && gone.has(meetingId))) { resolve(); return done }
      if (kind !== 'gist' && running?.entry.kind === 'gist') running.abort.abort()
      if (kind === 'readahead') {
        for (const e of waiting.filter((x) => x.kind === 'readahead')) { waiting.splice(waiting.indexOf(e), 1); e.resolve() }
      } else if (kind === 'index') {
        // a pass goes over every meeting: one waiting is enough
        const queued = waiting.find((x) => x.kind === 'index')
        if (queued) { resolve(); return queued.done }
      } else if (kind !== 'folder' && kind !== 'gist' && (running?.entry.kind === 'readahead' || running?.entry.kind === 'index' || running?.entry.kind === 'folder' || running?.entry.late)) running.abort.abort()
      waiting.push({ job, kind, meetingId, done, resolve, reject, onWait, modelReady: options?.modelReady })
      pump()
      return done
    },
    /**
     * What waited on a job stopped waiting (the summary, on a meeting's voices): the job goes behind the other work.
     * One already running carries on until something else needs the queue, then starts over after it.
     */
    later(meetingId: string, kind: JobKind) {
      for (const e of waiting) if (e.meetingId === meetingId && e.kind === kind) e.late = true
      if (running?.entry.meetingId === meetingId && running.entry.kind === kind) running.entry.late = true
    },
    /**
     * Resume replaces only old analysis, without the permanent tombstone used for deletion. The voices pass is not
     * analysis: it goes only when asked for by kind (the person stopped the meeting's transcript). By kind too: the
     * summary alone, or the model's last read of the meeting (both go when the person stops the summary).
     */
    cancelAnalysis(meetingId: string, kind?: 'enhance' | 'gist' | 'voices' | 'readahead'): Promise<void> {
      const matches = (e: Entry) => e.meetingId === meetingId && (kind ? e.kind === kind : e.kind === 'enhance' || e.kind === 'readahead' || e.kind === 'folder' || e.kind === 'gist')
      for (const e of waiting.filter(matches)) { waiting.splice(waiting.indexOf(e), 1); e.cancelled = true; e.resolve() }
      if (!running || !matches(running.entry)) { tellHeld(); return Promise.resolve() }
      const { entry, abort } = running
      entry.cancelled = true; abort.abort(CANCEL_MODEL)
      tellHeld()
      return entry.done.catch(() => {})
    },
    /** call when any recording starts or stops */
    recordingChanged() {
      if (o.recording()) disarmIdle()
      if (o.recording() && (running?.entry.kind === 'index' || running?.entry.kind === 'folder' || running?.entry.kind === 'gist')) running.abort.abort()
      if (o.recording() && o.smallMac) {
        // a read ahead waiting would be stale by the time the meeting ends
        for (const e of waiting.filter((x) => x.kind === 'readahead')) { waiting.splice(waiting.indexOf(e), 1); e.resolve() }
        // cancelled, not paused: a load in progress stops too, so the speech models get the memory (it runs again later)
        running?.abort.abort(CANCEL_MODEL)
        void release()
      }
      pump()
    },
    /**
     * call when a dictation starts or ends. While someone dictates, the running job stops (it starts over after, as for a
     * recording) and nothing new starts; a small Mac also lets the notes model go so the speech model has the memory
     * (an 8 GB laptop can't hold both).
     */
    dictationChanged() {
      if (o.dictating?.()) {
        disarmIdle()
        running?.abort.abort(o.smallMac ? CANCEL_MODEL : undefined)
        if (o.smallMac) void release()
        if (!holding) holdTimer ??= setTimeout(() => { holdTimer = undefined; holding = true; tellHeld() }, o.heldAfterMs ?? HELD_AFTER_MS)
      } else {
        clearTimeout(holdTimer); holdTimer = undefined; holding = false
      }
      pump()
    },
    /**
     * The meeting's job of this kind would run now but for a dictation that has lasted HELD_AFTER_MS: stopped for it, or
     * waiting behind it. Never while it runs, or while something else holds it back too (a recording, the notes model
     * still downloading, transcription behind). A resumed job can send its first update before tellHeld refreshes
     * the set, so check that the dictation is still holding jobs.
     */
    heldByDictation: (meetingId: string, kind: JobKind) => holding && held.has(`${kind} ${meetingId}`),
    /** fn hears of each meeting whose jobs began or stopped waiting for a dictation (heldByDictation) */
    onHeld(fn: (meetingId: string) => void) { holdListeners.push(fn) },
    /** the meeting was deleted: its waiting jobs are dropped, its running one stopped, and any added later never run */
    cancel(meetingId: string) {
      gone.add(meetingId)
      for (const e of waiting.filter((x) => x.meetingId === meetingId)) { waiting.splice(waiting.indexOf(e), 1); e.resolve() }
      if (running?.entry.meetingId === meetingId) running.abort.abort()
      pump()
    },
    /** the first notes model has landed: what waited for it runs now */
    modelArrived() { pump() },
    busy: () => !!running || waiting.length > 0,
  }
}
export type Queue = ReturnType<typeof createQueue>
