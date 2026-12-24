import type { ContextChip } from '../../shared/askContext'
import type { CliMethods } from '../../shared/cliProtocol'
import { isSpoken, WHISPER_CODES, type Spoken } from '../../shared/spoken'
import { transcriptionBusy, type TranscriptionState } from '../../shared/transcription'
import type { NoteView } from '../../shared/types'
import type { Store } from '../store'
import type { Notes } from '../notes'
import type { NotesChoice } from '../notesModels'
import type { Conversations } from '../library/conversations'
import type { TranscriptionUpdate } from '../savedTranscription'
import { CliFailure, type CliApp } from './server'

type Reread = { ok: true; model: string } | { ok: false; code: 'not-found' | 'busy' | 'unavailable' | 'failed'; message: string }
export function acceptReread(result: Reread): string {
  if (!result.ok) throw new CliFailure(result.code, result.message)
  return result.model
}
export function cliLanguage(language?: string): Spoken | undefined {
  if (language === undefined) return undefined
  if (language === 'auto') return 'multi'
  if (isSpoken(language)) return language
  throw new CliFailure('bad-request', `Language must be auto or one of: ${WHISPER_CODES.join(', ')} (multi also accepts automatic detection).`)
}
/** Growing answers become only the suffix the terminal has not printed. */
export function textDeltas(emit: (event: CliMethods['ask']['event']) => void) {
  let sent = ''
  return (text: string) => {
    if (!text.startsWith(sent)) return
    const next = text.slice(sent.length)
    sent = text
    if (next) emit({ type: 'token', text: next })
  }
}
export function progressEvents(emit: (event: CliMethods['retranscribe']['event']) => void, ofMs: number, now = Date.now) {
  let last = -Infinity
  return (ms: number) => {
    const at = now()
    if (at - last < 250 && !(ofMs > 0 && ms >= ofMs)) return
    last = at
    emit({ type: 'progress', ms: Math.max(0, ms), ofMs: Math.max(0, ofMs) })
  }
}

/** Register before starting a job so even an immediate completion is observed. */
function observe<T>(subscribe: (update: (value: T) => void) => () => void, signal: AbortSignal) {
  const buffered: T[] = []
  let listener: ((value: T) => void) | undefined
  let reject!: (error: Error) => void
  const aborted = new Promise<never>((_yes, no) => { reject = no })
  // A start can fail before anyone awaits the abort promise.
  void aborted.catch(() => {})
  const abort = () => reject(new CliFailure('stopped', 'The connection closed while waiting. The job continues in Yogurt.'))
  const unsubscribe = subscribe(value => { if (listener) listener(value); else buffered.push(value) })
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  return {
    aborted,
    listen(fn: (value: T) => void) { listener = fn; for (const value of buffered.splice(0)) fn(value) },
    close() { unsubscribe(); signal.removeEventListener('abort', abort) },
  }
}
export function createCliApp(d: {
  store: Pick<Store, 'meeting' | 'transcriptionWork' | 'folder' | 'segments' | 'notes'>
  transcriptProgress?: (id: string) => number | undefined
  transcriptModel?: (id: string) => string | null
  models: () => Promise<CliMethods['models']['result']>
  transcribeAgain: (id: string, o: { model?: string; spoken?: Spoken }) => Promise<Reread>
  subscribeTranscript: (listener: (update: TranscriptionUpdate) => void) => () => void
  subscribeDownload: (listener: (model: string, fraction: number) => void) => () => void
  notes: Pick<Notes, 'view' | 'written' | 'subscribe' | 'active'>
  notesReady: () => boolean
  chooseNotes: (spec: string) => Promise<NotesChoice>
  defaultNotes: () => Promise<string>
  writeAgain: (id: string, instruction: string, choice?: NotesChoice) => boolean
  askOnce: Conversations['askOnce']
}): CliApp {
  const meeting = (id: string) => {
    const row = d.store.meeting(id)
    if (!row || row.trashedAt != null) throw new CliFailure('not-found', `Meeting ${id} is missing or in the Trash.`)
    return row
  }
  return {
    models: () => d.models(),
    async activity() {
      const meetings: CliMethods['activity']['result']['meetings'] = []
      const rows = new Map(d.store.transcriptionWork().map(m => [m.id, m]))
      for (const id of d.notes.active()) { const m = rows.has(id) ? undefined : d.store.meeting(id); if (m && m.trashedAt == null) rows.set(id, m) }
      for (const row of rows.values()) {
        const view = d.notes.view(row.id)
        const state = transcriptionBusy(row.transcriptionState) ? row.transcriptionState! : (row.state === 'recording' && !row.transcriptionDeferred || view.status === 'waiting' && view.step === 'transcribing') ? 'transcribing' : undefined
        const summary = view.status === 'writing' ? 'writing' : view.status === 'waiting' ? view.step === 'loading' ? 'loading' : 'waiting' : undefined
        if (!state && !summary) continue
        meetings.push({ id: row.id, ...(state ? { transcription: { state, ms: d.transcriptProgress?.(row.id) ?? null, ofMs: row.durationMs ?? Math.max(0, (row.endedAt ?? row.startedAt) - row.startedAt), model: d.transcriptModel?.(row.id) ?? row.transcriptionModel ?? null } } : {}), ...(summary ? { summary: { state: summary } } : {}) })
      }
      return { meetings }
    },
    async retranscribe(p, emit, signal) {
      const spoken = cliLanguage(p.language), row = meeting(p.id)
      const watch = observe(d.subscribeTranscript, signal)
      let unDownload = () => {}
      try {
        const downloads: Array<[string, number]> = []
        let chosen: string | undefined
        const flushDownloads = () => { for (const [model, fraction] of downloads.splice(0)) if (model === chosen) emit({ type: 'download', model, fraction }) }
        unDownload = d.subscribeDownload((model, fraction) => { downloads.push([model, fraction]); if (chosen && p.wait) flushDownloads() })
        chosen = acceptReread(await d.transcribeAgain(p.id, { model: p.model, spoken }))
        if (!p.wait) return { state: 'queued', model: chosen }
        flushDownloads()
        const progress = progressEvents(emit, Math.max(0, (row.endedAt ?? row.startedAt) - row.startedAt))
        let previous: TranscriptionState | undefined, ended = false
        const done = new Promise<CliMethods['retranscribe']['result']>(resolve => {
          const update = (value: TranscriptionUpdate) => {
            if (value.id !== p.id || ended) return
            if (value.ms !== undefined) progress(value.ms)
            if (value.state && value.state !== previous) { previous = value.state; emit({ type: 'state', state: value.state }) }
            if (value.state === 'done' || value.state === 'stopped' || value.state === 'error') { ended = true; resolve({ state: value.state, model: chosen!, lines: d.store.segments(p.id).length }) }
          }
          watch.listen(update)
          update({ id: p.id, state: d.store.meeting(p.id)?.transcriptionState ?? undefined })
        })
        return await Promise.race([done, watch.aborted])
      } finally { watch.close(); unDownload() }
    },
    async summarize(p, emit, signal) {
      const row = meeting(p.id), status = d.notes.view(p.id).status
      if (row.state === 'recording' || row.state === 'prepared' || transcriptionBusy(row.transcriptionState) || status === 'waiting' || status === 'writing') throw new CliFailure('busy', 'This meeting is recording, transcribing or writing. Wait for it to finish.')
      if (!d.store.segments(p.id).some(s => s.text.trim()) && !d.store.notes(p.id).mine.trim() && !(p.instruction?.trim() && d.store.notes(p.id).enhanced?.trim())) throw new CliFailure('unavailable', 'This meeting has no transcript or notes to summarize.')
      const choice = p.model === undefined ? undefined : await d.chooseNotes(p.model)
      if (!choice && !d.notesReady()) throw new CliFailure('unavailable', 'The notes model is not ready yet. Download it in Settings → Models.')
      const model = choice?.spec ?? await d.defaultNotes()
      const watch = observe(d.notes.subscribe, signal)
      let transcriptDone: (state: 'stopped' | 'error') => void = () => {}
      const unsubscribe = d.subscribeTranscript(update => { if (update.id === p.id && (update.state === 'stopped' || update.state === 'error')) transcriptDone(update.state) })
      try {
        if (!d.writeAgain(p.id, p.instruction ?? '', choice)) throw new CliFailure('busy', 'The meeting cannot write a summary yet. Wait for its current work to finish.')
        if (!p.wait) return { state: 'queued', model }
        emit({ type: 'state', state: 'waiting' })
        let previous = 'waiting', text = '', started = false
        let finish!: (state: 'done' | 'stopped' | 'error') => void
        const finished = new Promise<'done' | 'stopped' | 'error'>(resolve => { finish = resolve; transcriptDone = resolve })
        const update = (view: NoteView) => {
          if (view.meetingId !== p.id) return
          const state = view.status === 'writing' ? 'writing' : view.status === 'waiting' ? view.step === 'loading' ? 'loading' : 'waiting' : undefined
          if (state) started = true
          if (started && ['done', 'stopped', 'failed', 'empty', 'idle'].includes(view.status)) finish(view.status === 'done' ? 'done' : view.status === 'stopped' ? 'stopped' : 'error')
          if (state && state !== previous) { previous = state; emit({ type: 'state', state }) }
          if (view.draft && view.draft !== text) { text = view.draft; emit({ type: 'text', text }) }
        }
        watch.listen(update)
        update(d.notes.view(p.id))
        const writing = d.notes.written(p.id)
        if (writing) void writing.then(() => { const status = d.notes.view(p.id).status; finish(status === 'done' ? 'done' : status === 'stopped' ? 'stopped' : 'error') }, () => finish('error'))
        const state = await Promise.race([finished, watch.aborted])
        return { state, model, ...(state === 'done' ? { summary: d.store.notes(p.id).enhanced ?? '' } : {}) }
      } finally { watch.close(); unsubscribe() }
    },
    async ask(p, emit, signal) {
      const chips: ContextChip[] = []
      if (p.folder !== undefined) {
        if (!d.store.folder(p.folder)) throw new CliFailure('not-found', `Folder ${p.folder} is missing.`)
        chips.push({ kind: 'folder', id: p.folder })
      }
      for (const id of p.meetings ?? []) { meeting(id); chips.push({ kind: 'meeting', id }) }
      const result = await d.askOnce(p.question, chips, { onText: textDeltas(emit), signal, timeoutMs: Infinity })
      if ('unavailable' in result) throw new CliFailure('unavailable', result.unavailable === 'model' ? 'The notes model is not ready yet. Download it in Settings → Models.' : 'A recording or transcription is going on. Try again when it finishes.')
      return { answer: result.answer, sources: result.sources.map(({ n, meetingId, title, startedAt, atMs }) => ({ n, meetingId, title, startedAt, atMs })), ...(result.stopped ? { stopped: true } : {}) }
    },
  }
}
