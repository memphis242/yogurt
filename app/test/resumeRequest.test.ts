import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Ask } from '../src/renderer/src/components/Chat'
import { NoteMenu } from '../src/renderer/src/components/NoteMenu'
import { Note, ManualSummary } from '../src/renderer/src/screens/Note'
import { TranscriptionControl, TranscriptionNotice, type TranscriptNotice } from '../src/renderer/src/components/Transcription'
import { SpokenMenu } from '../src/renderer/src/components/SpokenMenu'
import { motion } from '../src/renderer/src/motion'
import { toasts } from '../src/renderer/src/components/TrashToast'
import type { MeetingView, NoteView, SetupState, WidgetView } from '../src/shared/types'

// Run the note's effects and handlers without mounting editors, a browser, or capture.
const hooks = vi.hoisted(() => ({ values: [] as unknown[], refs: [] as { current: unknown }[],
  memos: [] as unknown[], effects: [] as { deps?: unknown[]; run: () => void | (() => void); cleanup?: () => void; pending: boolean }[],
  state: 0, ref: 0, memo: 0, effect: 0 }))
vi.mock('react', async original => {
  const effect = (run: () => void | (() => void), deps?: unknown[]) => {
    const i = hooks.effect++, prev = hooks.effects[i]
    hooks.effects[i] = { run, deps, cleanup: prev?.cleanup, pending: !prev || !deps || deps.some((dep, index) => dep !== prev.deps?.[index]) }
  }
  return { ...await original<typeof import('react')>(), useContext: () => session,
  useState: (initial: unknown) => {
    const i = hooks.state++
    if (!(i in hooks.values)) hooks.values[i] = typeof initial === 'function' ? initial() : initial
    return [hooks.values[i], (next: unknown) => { hooks.values[i] = typeof next === 'function' ? next(hooks.values[i]) : next }]
  },
  useRef: (initial: unknown) => hooks.refs[hooks.ref++] ?? (hooks.refs[hooks.ref - 1] = { current: initial }),
  useMemo: (make: () => unknown) => { const i = hooks.memo++; return hooks.memos[i] ?? (hooks.memos[i] = make()) },
  useLayoutEffect: effect, useEffect: effect,
  }
})
vi.mock('react-dom', async original => ({ ...await original<typeof import('react-dom')>(), createPortal: (node: unknown) => node }))
const motionMode = vi.hoisted(() => ({ reduced: true }))
vi.mock('../src/renderer/src/motion', async original => ({ ...await original<typeof import('../src/renderer/src/motion')>(), useReducedMotion: () => motionMode.reduced }))
let meeting: MeetingView, notes: NoteView
const session = { view: null as WidgetView | null, recording: false, stopped: undefined as { id: string; pointer: boolean } | undefined,
  stop: (id: string, pointer: boolean) => { window.yogurt.meetings.stop(id); session.stopped = { id, pointer }; session.recording = false; return true } }
let meetingChanged: () => void, notesChanged: (notes: NoteView) => void
const setPaused = vi.fn()
const resume = vi.fn(), consumed = vi.fn(), title = vi.fn(), source = vi.fn()
const meetingListeners=new Set<()=>void>()
const transcriptGet = vi.fn(), stopSummary = vi.fn(), stopTranscription = vi.fn()
let segmentChanged: (line: { meetingId: string; text: string }) => void, transcriptChanged: (id: string) => void, setupChanged: (state: SetupState) => void
let requested: (() => void) | undefined
let fixtureNumber = 0
let tree: ReactNode
let toolbarRecorder = true
const unmount = () => { hooks.effects.forEach(effect => effect.cleanup?.()); hooks.values = []; hooks.refs = []; hooks.memos = []; hooks.effects = [] }
async function render() {
  hooks.state = 0; hooks.ref = 0; hooks.memo = 0; hooks.effect = 0
  session.recording = toolbarRecorder && meeting.state === 'recording' && session.stopped?.id !== meeting.id
  session.view = meeting.state === 'recording' ? { kind: 'recording', meetingId: meeting.id, paused: meeting.paused, at: Date.now(), elapsedMs: 10_000 } as WidgetView : null
  tree = Note({ id: meeting.id, onTitleChange: title, onSource: source, onResumeRequested: requested })
  for (const effect of hooks.effects) if (effect.pending) {
    effect.cleanup?.()
    effect.cleanup = effect.run() || undefined
    effect.pending = false
  }
  for (let i = 0; i < 6; i++) await Promise.resolve()
}
function find(node: ReactNode, id: string | typeof NoteMenu | typeof Ask | typeof ManualSummary | typeof TranscriptionControl | typeof SpokenMenu): ReactElement<Record<string, unknown>> | undefined {
  if (Array.isArray(node)) return node.map(child => find(child, id)).find(Boolean)
  if (!isValidElement<Record<string, unknown>>(node)) return
  return node.type === id || typeof node.type === 'function' && node.type.name === id || node.props.className === id || node.props.id === id || node.props['data-testid'] === id || node.props.testId === id ? node : find([node.props.children, node.props.primary] as ReactNode, id)
}
beforeEach(() => {
  motionMode.reduced = true
  toolbarRecorder = true
  vi.clearAllMocks();meetingListeners.clear();meetingChanged=()=>meetingListeners.forEach(cb=>cb())
  meeting = { id: `resume-fixture-${++fixtureNumber}`, title: 'Resume fixture', startedAt: Date.now() - 60_000, endedAt: Date.now(), eventId: null, app: null, attendees: [], state: 'stopped', language: null, titleSource: 'calendar' }
  notes = { meetingId: meeting.id, mine: '', enhanced: null, edited: false, status: 'writing', draft: '', peopleChanged: false }
  requested = undefined; session.stopped = undefined
  vi.stubGlobal('document', { getElementById: () => ({ nodeType: 1 }), dispatchEvent: vi.fn(), querySelector: () => null })
  transcriptGet.mockResolvedValue([])
  resume.mockImplementation(async () => {
    meeting = { ...meeting, state: 'recording', endedAt: null }; session.stopped = undefined; meetingChanged()
    return { id: meeting.id }
  })
  setPaused.mockImplementation(async (_id: string, paused: boolean) => {
    meeting = { ...meeting, paused: paused || undefined }; meetingChanged(); return true
  })
  stopSummary.mockResolvedValue(undefined); stopTranscription.mockResolvedValue(undefined)
  vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn(), matchMedia: () => ({ matches: true }), yogurt: {
    pageUndo: { setActive: vi.fn(), onCommand: () => vi.fn(), native: vi.fn() },
    meetings: { get: async () => meeting, onChange: (cb: typeof meetingChanged) => { meetingListeners.add(cb); return ()=>meetingListeners.delete(cb) }, resume, setPaused, stop: vi.fn() },
    notes: { stop: stopSummary, setMine: async (_id: string, _text: string, revision: number) => ({ revision, status: 'saved' }), get: async () => notes, onChange: (cb: typeof notesChanged) => { notesChanged = cb; return vi.fn() } },
    transcript: { stop: stopTranscription, get: transcriptGet, onSegment: (cb: typeof segmentChanged) => { segmentChanged = cb; return vi.fn() }, onSpeakers: (cb: typeof transcriptChanged) => { transcriptChanged = cb; return vi.fn() } },
    setup: { state: async () => ({ phase: 'ready', fraction: 1 }), onState: (cb: typeof setupChanged) => { setupChanged = cb; return vi.fn() } },
    audio: { tracks: async()=>[], onDeleted:()=>vi.fn() },
    widget: { state: async () => null, onState: () => vi.fn() },
    preCall: { state: async () => null, onChange: () => vi.fn(), cancel: vi.fn() },
  } })
})
afterEach(() => { unmount(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('confirms only an explicit successful automatic-recording cancellation with the existing toast', async () => {
  meeting.state = 'prepared'; notes.status = 'idle'
  const toast = vi.spyOn(toasts, 'add').mockReturnValue('cancelled')
  let done!: () => void
  vi.mocked(window.yogurt.preCall.cancel).mockImplementation(() => new Promise(resolve => { done = resolve }))
  await render(); await render()
  ;(find(tree, 'PreparedRecording')!.props.onCancel as () => void)()
  expect(toast).not.toHaveBeenCalled()
  done(); await render(); await render()
  expect(toast).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ title: 'Recording won’t start automatically.' }))
  expect(find(tree, 'PreCallStatus')).toBeUndefined()
})

it.each(['cancelled', 'changed', 'failed'] as const)('does not replay a toast or a details paragraph when opening a %s note', async phase => {
  meeting.state = 'prepared'; notes.status = 'idle'
  const toast = vi.spyOn(toasts, 'add').mockReturnValue('notice')
  window.yogurt.preCall.state = async () => ({ meetingId: meeting.id, start: Date.now(), earlyStart: true, phase })
  await render(); await render()
  expect(toast).not.toHaveBeenCalled()
  expect(find(tree, 'PreCallStatus')).toBeUndefined()
  expect(find(tree, 'PreparedRecording')!.props.state).toMatchObject({ phase })
})

it('reports a rejected cancellation as a failed action without claiming recording was cancelled', async () => {
  meeting.state = 'prepared'; notes.status = 'idle'
  const toast = vi.spyOn(toasts, 'add').mockReturnValue('error')
  vi.mocked(window.yogurt.preCall.cancel).mockRejectedValue(new Error('IPC unavailable'))
  await render(); await render()
  ;(find(tree, 'PreparedRecording')!.props.onCancel as () => void)()
  await render(); await render()
  expect(toast).toHaveBeenCalledExactlyOnceWith({ type: 'error', title: "Yogurt couldn't make that change. Try again." })
})

it('waits for the recording note to be visible before mounting the Ask dialog into it', async () => {
  meeting.state = 'recording'; requested = undefined
  vi.stubGlobal('document', { getElementById: () => ({ nodeType: 1 }), dispatchEvent: vi.fn(), querySelector: () => null })
  await render(); await render()
  const area = {} as HTMLDivElement
  const ref = find(tree, 'note-reading-area')!.props.ref as { current: HTMLDivElement } | ((node: HTMLDivElement) => void)
  if (typeof ref === 'function') ref(area)
  else ref.current = area
  await render()
  expect(find(tree, Ask)!.props.anchor).toBeNull()
  ;(find(tree, 'loading-note-frame')!.props.onReady as () => void)()
  await render()
  expect(find(tree, Ask)!.props.anchor).toBe(area)
})

it('leaves the recorder in Workspace and has no page-local recording controls', async () => {
  meeting.state = 'recording'; notes.status = 'idle'
  await render(); await render()
  expect(find(tree, 'note-wave')).toBeUndefined()
  expect(find(tree, 'note-pause')).toBeUndefined()
  expect(find(tree, 'note-stop')).toBeUndefined()
  expect(find(tree, 'StartRecording')?.props.newNote).toBe(true)
  expect(find(tree, NoteMenu)?.props.recordingActions).toBeUndefined()
})

it.each([null, 'fixture-event'])('keeps prepared-note start in the toolbar and removes the inline mic (event=%s)', async eventId => {
  meeting = { ...meeting, state: 'prepared', eventId, endedAt: null }; notes.status = 'idle'
  const startPrepared = vi.fn(async () => ({ id: meeting.id }))
  Object.assign(window.yogurt.meetings, { startPrepared })
  await render(); await render()
  expect(find(tree, 'MicMenu')).toBeUndefined()
  const prepared = find(tree, 'PreparedRecording')!
  expect(prepared).toBeDefined()
  ;(prepared.props.onStart as () => void)(); await render(); await render()
  expect(startPrepared).toHaveBeenCalledExactlyOnceWith(meeting.id)
  expect(find(tree, 'PreparedRecording')!.props.starting).toBe(false)
  expect(find(tree, 'note-notes-tab')!.props['aria-selected']).toBe(true)
})

it('keeps a trashed prepared note restorable without start or microphone controls', async () => {
  meeting = { ...meeting, state: 'prepared', trashedAt: Date.now() }; notes.status = 'idle'
  await render(); await render()
  expect(find(tree, 'PreparedRecording')).toBeUndefined()
  expect(find(tree, 'StartRecording')?.props.newNote).toBe(true)
  expect(find(tree, 'MicMenu')).toBeUndefined()
  expect(find(tree, 'PreCallStatus')).toBeUndefined()
  expect(find(tree, 'note-restore')).toBeDefined()
})

it.each([false, true])('keeps Resume in the toolbar through Stop, saving and transcription (reduced motion=%s)', async reduced => {
  motionMode.reduced = reduced
  meeting = { ...meeting, state: 'recording', endedAt: null }; notes.status = 'idle'
  await render(); await render()
  expect(find(tree, 'note-resume')).toBeUndefined()
  session.stop(meeting.id, true)
  await render()
  expect(find(tree, 'note-resume')).toBeDefined()
  expect(find(tree, TranscriptionControl)?.props.state).toBe('transcribing')
  for (const state of ['recording', 'stopped'] as const) {
    meeting = { ...meeting, state, endedAt: state === 'stopped' ? Date.now() : null, stopSavePending: true }
    meetingChanged(); await render(); await render(); await render()
    const button = find(tree, 'note-resume')!
    expect(button).toBeDefined()
    expect(button.props.primaryBusy).toBe(true)
    expect(find(tree, 'StartRecording')?.props.primaryBusy).toBe(true)
    expect(find(tree, TranscriptionControl)?.props.state).toBe('transcribing')
    expect(find(tree, TranscriptionControl)?.props.leaving).toBe(false)
    ;(button.props.onPrimary as () => void)(); await render()
    expect(resume).not.toHaveBeenCalled()
  }
  meeting = { ...meeting, stopSavePending: undefined, transcriptionState: 'transcribing' }
  notes = { ...notes, status: 'waiting', step: 'transcribing' }
  meetingChanged(); notesChanged(notes); await render(); await render()
  expect(find(tree, 'note-resume')?.props.primaryBusy).toBe(false)
  expect(find(tree, TranscriptionControl)?.props.state).toBe('transcribing')
})

it.each([false, true])('switches a deep panel immediately and remembers each notes tab (reduced motion=%s)', async reduced => {
  motionMode.reduced = reduced
  window.matchMedia = () => ({ matches: reduced }) as MediaQueryList
  notes = { ...notes, status: 'done', enhanced: 'The summary.', mine: 'My notes.' }
  await render(); await render()
  const click = async (id: string) => {
    ;(find(tree, id)!.props.onClick as (event: { detail: number }) => void)({ detail: 1 })
    await render()
  }
  await click('note-notes-tab')
  const scroll = Object.assign(new EventTarget(), { scrollTop: 0, scrollHeight: 3000, clientHeight: 600 })
  ;(find(tree, 'note-page-scroll')!.props.ref as { current: unknown }).current = scroll
  await click('note-summary-tab'); await click('note-notes-tab')
  scroll.scrollTop = 850
  // A click can arrive before the browser dispatches the pending scroll event.
  await click('note-summary-tab')
  expect(find(tree, 'note-summary-tab')!.props['aria-selected']).toBe(true)
  expect(scroll.scrollTop).toBe(0)
  scroll.scrollTop = 340
  await click('note-notes-tab')
  expect(scroll.scrollTop).toBe(850)
  await click('note-summary-tab')
  expect(scroll.scrollTop).toBe(340)
  unmount()
  await render(); await render()
  ;(find(tree, 'note-page-scroll')!.props.ref as { current: unknown }).current = scroll
  await render()
  await click('note-notes-tab')
  expect(scroll.scrollTop).toBe(850)
})

it.each(['recording', 'paused', 'transcribing', 'summarizing', 'done'] as const)('keeps reading tools on Transcript and keeps the language choice available for the next recording: %s', async phase => {
  const live = phase === 'recording' || phase === 'paused'
  meeting = { ...meeting, state: live ? 'recording' : phase === 'done' ? 'done' : 'stopped', paused: phase === 'paused' || undefined }
  notes = { ...notes, status: live ? 'idle' : phase === 'done' ? 'done' : 'waiting', step: phase === 'transcribing' ? 'transcribing' : undefined, enhanced: phase === 'done' ? 'Summary.' : null }
  window.yogurt.audio.tracks = async () => ['me']
  await render(); await render()
  ;(find(tree, 'note-transcript-toggle')!.props.onClick as (event: { detail: number }) => void)({ detail: 0 })
  await render()
  expect(find(tree, 'note-primary-tools')).toBeDefined()
  expect(find(tree, SpokenMenu)).toBeDefined()
  // language, then search: nothing else sits in the row
  const tools = (find(tree, 'note-primary-tools')!.props.children as ReactNode[]).filter(isValidElement) as ReactElement<{ className?: string }>[]
  expect(tools.map(tool => tool.props.className ?? tool.type)).toEqual([SpokenMenu, 'note-transcript-tools'])
  expect(find(tree, 'Transcript')!.props).not.toHaveProperty('modeSlot')
  ;(find(tree, 'note-notes-tab')!.props.onClick as (event: { detail: number }) => void)({ detail: 0 })
  await render()
  expect(find(tree, 'note-primary-tools')).toBeUndefined()
  expect(find(tree, SpokenMenu)).toBeUndefined()
  if (live || phase === 'transcribing') {
    expect(find(tree, 'note-summary-tab')).toBeUndefined()
  } else {
    ;(find(tree, 'note-summary-tab')!.props.onClick as (event: { detail: number }) => void)({ detail: 0 })
    await render()
    expect(find(tree, 'note-primary-tools')).toBeUndefined()
    expect(find(tree, SpokenMenu)).toBeUndefined()
  }
})

it.each(['note-notes-tab', 'note-transcript-toggle', 'note-summary-tab'])('preserves the reading tab when resuming from %s, using Transcript when Summary closes', async tab => {
  notes = { ...notes, status: 'done', mine: 'Keep this decision.' }; requested = undefined
  let finish!: () => void
  resume.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ id: meeting.id }) }))
  await render(); await render()
  ;(find(tree, tab)!.props.onClick as (e: { detail: number }) => void)({ detail: 0 }); await render()
  ;(find(tree, 'note-resume')!.props.onPrimary as () => void)()
  await render()
  meeting = { ...meeting, state: 'recording', endedAt: null }; session.stopped = undefined; meetingChanged()
  await render(); await render()
  const selected = tab === 'note-summary-tab' ? 'note-transcript-toggle' : tab
  expect(find(tree, selected)?.props['aria-selected']).toBe(true)
  finish(); await render(); await render()
  expect(resume).toHaveBeenCalledExactlyOnceWith(meeting.id)
  expect(find(tree, selected)?.props['aria-selected']).toBe(true)
})

it.each([undefined, 2 * 60_000, 30 * 60_000])('moves Resume at the later of Stop plus ten minutes and event end (%s), including after reopening', async eventLength => {
  vi.useFakeTimers()
  const stopped = Date.now()
  meeting.endedAt = stopped
  session.stopped = { id: meeting.id, pointer: true }
  if (eventLength) { meeting.eventId = 'invite'; meeting.eventEndedAt = stopped + eventLength }
  requested = undefined; notes.status = 'done'; notes.edited = true
  await render(); await render()
  vi.advanceTimersByTime(Math.max(10 * 60_000, eventLength ?? 0) - 1); await render()
  expect(find(tree, 'note-resume')?.props.primaryLabel).toBe('Resume recording')
  expect(find(tree, 'StartRecording')?.props.primaryLabel).toBe('Resume recording')
  expect(find(tree, 'StartRecording')?.props.newNote).toBeUndefined()
  expect(find(tree, 'StartRecording')?.props.onResume).toBeUndefined()
  vi.advanceTimersByTime(1); await render()
  expect(find(tree, 'note-resume')).toBeUndefined()
  expect(find(tree, 'StartRecording')?.props.newNote).toBe(true)
  expect(find(tree, NoteMenu)?.props.onResume).toBeUndefined()
  expect(find(tree, 'StartRecording')?.props.onResume).toBeTypeOf('function')
  unmount(); await render(); await render()
  expect(find(tree, 'note-resume')).toBeUndefined()
  expect(find(tree, 'StartRecording')?.props.newNote).toBe(true)
  ;(find(tree, 'StartRecording')!.props.onResume as () => void)(); await render()
  expect(find(tree, 'resume-confirm')).toBeDefined()
  expect(resume).not.toHaveBeenCalled()
})

it('keeps the status beside Share and protects unavailable notes in the recording menu', async () => {
  meeting.endedAt = null
  await render(); await render()
  expect(renderToStaticMarkup(find(tree, TranscriptionControl)!)).toContain('aria-label="Stop summarizing"')
  expect(find(tree, 'note-resume')).toBeUndefined()
  expect(find(tree, NoteMenu)?.props.onResume).toBeUndefined()
  expect(find(tree, 'StartRecording')?.props.onResume).toBeTypeOf('function')
  expect(find(tree, 'StartRecording')?.props.primaryBusy).toBe(false)
  const saved = meeting
  for (const patch of [{ trashedAt: 1 }, { source: 'audio-file' }, { stopSavePending: true }] as const) {
    meeting = { ...saved, ...patch }; meetingChanged(); await render(); await render()
    expect(find(tree, 'StartRecording')?.props.onResume).toBeUndefined()
    expect(find(tree, 'note-resume')).toBeUndefined()
    expect(find(tree, 'StartRecording')?.props.newNote).toBe(true)
  }
})

it.each(['waiting', 'writing'] as const)('resumes once during a %s summary and moves Summary to Transcript', async status => {
  notes.status = status
  await render(); await render()
  ;(find(tree, 'note-summary-tab')!.props.onClick as (e: { detail: number }) => void)({ detail: 0 }); await render()
  requested = () => { consumed(); requested = undefined }
  await render(); await render(); await render()
  expect(consumed).toHaveBeenCalledOnce()
  expect(resume).toHaveBeenCalledExactlyOnceWith(meeting.id)
  expect(find(tree, 'note-transcript-toggle')?.props['aria-selected']).toBe(true)
})

it.each(['mine', 'enhanced'])('resumes the selected %s tab after navigation', async side => {
  session.stopped = { id: meeting.id, pointer: true }
  await render(); await render()
  ;(find(tree, side === 'mine' ? 'note-notes-tab' : 'note-summary-tab')!.props.onClick as (e: { detail: number }) => void)({ detail: 1 })
  await render()
  expect(find(tree, 'note-summary-tab')?.props['aria-selected']).toBe(side === 'enhanced')
  unmount()
  requested = () => { consumed(); requested = undefined }
  await render(); await render(); await render(); await render()
  expect(resume).toHaveBeenCalledExactlyOnceWith(meeting.id)
  expect(find(tree, 'note-transcript-toggle')?.props['aria-selected']).toBe(side === 'enhanced')
  expect(find(tree, 'note-notes-tab')?.props['aria-selected']).toBe(side === 'mine')
})

it('does not send Resume if navigation unmounts the note before its queued effect', async () => {
  meeting.transcriptionState = 'transcribing'
  await render(); await render()
  ;(find(tree, 'note-resume')!.props.onPrimary as () => void)()
  await Promise.resolve(); await Promise.resolve()
  unmount(); meeting.transcriptionState = 'done'
  await render(); await render()
  expect(resume).not.toHaveBeenCalled()
})

it('asks before replacing an edited summary even while it is writing', async () => {
  notes.edited = true
  requested = () => { consumed(); requested = undefined }
  await render(); await render(); await render()
  expect(consumed).toHaveBeenCalledOnce()
  expect(find(tree, 'resume-confirm')).toBeDefined()
  expect(resume).not.toHaveBeenCalled()
  ;(find(tree, 'resume-yes')!.props.onClick as () => void)()
  await render(); await render(); await render()
  expect(resume).toHaveBeenCalledExactlyOnceWith(meeting.id)
})

it.each(['body', 'recorder', 'tabs', 'menu', 'other'])('the Summary handoff after Stop respects focus in %s', async target => {
  vi.useFakeTimers(); motionMode.reduced = false
  meeting.state = 'recording'; notes = { ...notes, status: 'idle' }
  await render(); await render()
  session.stop(meeting.id, true)
  meeting = { ...meeting, state: 'stopped' }; meetingChanged()
  notesChanged({ ...notes, status: 'writing' })
  await render(); await render()
  const focus = vi.fn(), body = {}, active = target === 'body' ? body : { closest: (selector: string) => target === 'recorder' && selector === '#workspace-actions' ? {} : null }
  // an open menu is a role=menu popup on the page
  Object.assign(document, { body, activeElement: active, querySelector: (q: string) => (target === 'menu' && q === '[role="menu"]' ? {} : null) })
  const tabs = find(tree, 'note-primary-tabs')!.props.ref as { current: unknown }
  tabs.current = { contains: () => target === 'tabs' }
  ;(find(tree, 'note-summary-tab')!.props.ref as { current: unknown }).current = { focus }
  vi.advanceTimersByTime(120)
  expect(focus).toHaveBeenCalledTimes(['body', 'recorder', 'tabs'].includes(target) ? 1 : 0)
  tabs.current = null
  await render()
  expect(find(tree, 'note-summary-tab')!.props['aria-selected']).toBe(true)
})

it('after a live recording the page moves once to Summary and the loader follows the work', async () => {
  meeting.state = 'recording'; notes = { ...notes, status: 'idle', mine: '- ship Tuesday' }; requested = undefined
  await render(); await render()
  const html = (id: string | typeof TranscriptionControl) => renderToStaticMarkup(find(tree, id)!)
  const selected = () => ['note-transcript-toggle', 'note-notes-tab', 'note-summary-tab'].find(tab => find(tree, tab)?.props['aria-selected'])
  const tabs: (string | undefined)[] = [selected()]
  const step = async (next?: Partial<NoteView>) => { if (next) notesChanged({ ...notes, ...next }); await render(); await render(); tabs.push(selected()) }
  session.stop(meeting.id, false)
  meeting = { ...meeting, state: 'stopped' }; meetingChanged()
  await step()
  // Main publishes a waiting note while the live transcript and speakers finish.
  await step({ status: 'waiting', step: 'transcribing' })
  expect(selected()).toBe('note-notes-tab')
  // The recorder's header keeps Resume separate from the meeting's processing control beside Share.
  expect(find(tree, 'note-resume')!.props.primaryLabel).toBe('Resume recording')
  expect(find(find(tree, 'note-topbar'), TranscriptionControl)).toBe(find(tree, TranscriptionControl))
  expect(html(TranscriptionControl)).toContain('aria-label="Stop transcription"')
  expect(html(TranscriptionControl)).toContain('>Transcribing<')
  expect(html(TranscriptionControl)).toContain('data-icon="Loader"')
  expect(html(TranscriptionControl)).toContain('>Stop<')
  expect(html(TranscriptionControl)).toContain('summary-stop-square')
  expect(find(tree, 'note-summary-tab')).toBeUndefined()
  expect(find(tree, 'note-summary-phase')).toBeUndefined()
  expect(find(tree, 'NoteReadingPane')!.props.generating).toBe(false)
  expect(find(tree, 'note-transcript-toggle')!.props['data-working']).toBe(true)
  expect(html('note-transcript-toggle')).toContain('data-icon="Loader"')
  expect(find(tree, 'note-transcript-toggle')!.props['aria-describedby']).toBe('note-transcript-phase')
  expect(find(tree, 'note-transcript-phase')!.props).toMatchObject({ hidden: true, children: 'Transcribing…' })
  expect(find(tree, NoteMenu)?.props.generation).toMatchObject({ reason: 'Transcribing…' })
  expect((find(tree, NoteMenu)?.props.transcription as { reason?: string }).reason).toBe('Transcribing…')
  expect(find(tree, 'StartRecording')?.props.primaryBusy).toBe(false)
  // the speakers land on the Transcript tab, unwatched: nothing moves
  transcriptChanged(meeting.id); await step()
  expect(find(tree, 'note-summary-tab')).toBeUndefined()
  // The summary is queued. The same action now stops summarization.
  await step({ status: 'waiting' })
  expect(selected()).toBe('note-summary-tab')
  expect(find(find(tree, 'note-topbar'), TranscriptionControl)).toBe(find(tree, TranscriptionControl))
  expect(html(TranscriptionControl)).toContain('aria-label="Stop summarizing"')
  expect(html(TranscriptionControl)).toContain('>Preparing…<')
  expect(html(TranscriptionControl)).toContain('data-icon="Loader"')
  expect(html(TranscriptionControl)).toContain('>Stop<')
  expect(find(tree, 'note-resume')!.props.primaryLabel).toBe('Resume recording')
  expect(find(tree, 'note-summary-tab')!.props['data-working']).toBe(true)
  expect(html('note-summary-tab')).toContain('data-icon="Loader"')
  expect(find(tree, 'note-summary-phase')!.props.children).toBe('Preparing…')
  expect(find(tree, 'note-transcript-toggle')!.props['data-working']).toBeUndefined()
  expect(find(tree, 'note-transcript-toggle')!.props['aria-describedby']).toBeUndefined()
  expect(find(tree, 'note-transcript-phase')).toBeUndefined()
  expect(find(tree, 'Enhanced')!.props.presentation).toBe('waiting')
  expect(find(tree, 'NoteReadingPane')!.props.generating).toBe(true)
  expect(find(tree, NoteMenu)?.props.generation).toMatchObject({ reason: 'Preparing…' })
  await step({ status: 'writing', draft: '## Plan' })
  await step({ status: 'done', enhanced: '## Plan\n- Ship Tuesday', draft: '' })
  // exactly one tab change after Stop
  expect(tabs.filter((tab, i) => i > 0 && tab !== tabs[i - 1])).toEqual(['note-summary-tab'])
})

it.each([false, true])('after-call transcription hands the loader to Summary on its first render (reduced motion=%s)', async reduced => {
  vi.useFakeTimers(); motionMode.reduced = reduced
  meeting = { ...meeting, state: 'recording', transcriptionDeferred: true, transcriptionPending: true }
  notes.status = 'idle'
  await render(); await render(); await render()
  const tab = (name: string) => find(tree, name)?.props
  ;(tab('note-notes-tab')!.onClick as (e: { detail: number }) => void)({ detail: 1 })
  await render()
  expect(tab('note-notes-tab')!['aria-selected']).toBe(true)
  expect(tab('note-transcript-toggle')!['data-working']).toBeUndefined()
  session.stop(meeting.id, true)
  meeting = { ...meeting, state: 'stopped', transcriptionState: 'transcribing' }; meetingChanged()
  await render(); await render(); await render()
  expect(tab('note-transcript-toggle')).toMatchObject({ 'aria-selected': true, 'data-working': true })
  expect(tab('note-summary-tab')).toBeUndefined()
  meeting = { ...meeting, transcriptionState: 'done', transcriptionDeferred: false, transcriptionPending: false }
  meetingChanged(); await render(); await render()
  notesChanged({ ...notes, status: 'waiting' }); await render()
  expect(tab('note-summary-tab')).toMatchObject({ 'aria-selected': reduced, 'data-working': true })
  expect(tab('note-transcript-toggle')!['data-working']).toBeUndefined()
  vi.advanceTimersByTime(motion.micro); await render()
  notesChanged({ ...notes, status: 'writing', draft: '## Review' }); await render()
  expect(tab('note-summary-tab')).toMatchObject({ 'aria-selected': true, 'data-working': true })
  notesChanged({ ...notes, status: 'done', enhanced: '## Review' }); await render()
  expect(tab('note-summary-tab')!['aria-selected']).toBe(true)
  expect(tab('note-summary-tab')!['data-working']).toBeUndefined()
})

it.each(['queued', 'transcribing'] as const)('keeps a saved Summary readable during %s re-transcription', async transcriptionState => {
  meeting = { ...meeting, transcriptionState, transcriptionPending: true, transcriptionAgain: true }
  notes = { ...notes, status: 'done', enhanced: 'Edited summary', edited: true }
  await render(); await render(); await render()
  expect(find(tree, 'note-transcript-toggle')!.props['aria-selected']).toBe(true)
  ;(find(tree, 'note-summary-tab')!.props.onClick as (e: { detail: number }) => void)({ detail: 1 })
  await render()
  expect(find(tree, 'note-summary-tab')!.props['aria-selected']).toBe(true)
  expect(find(tree, 'note-summary-tab')!.props['data-working']).toBeUndefined()
  expect(find(tree, 'note-transcript-toggle')!.props['data-working']).toBe(true)
  expect(find(tree, 'Enhanced')!.props).toMatchObject({ presentation: 'saved', notes: { enhanced: 'Edited summary' } })
  expect(find(tree, 'NoteReadingPane')!.props.generating).toBe(false)
})

it('waits for both the deferred transcript and the summary queue, even if the note update arrives first', async () => {
  meeting = { ...meeting, transcriptionDeferred: true, transcriptionPending: true }
  notes.status = 'waiting'
  await render(); await render()
  expect(find(tree, 'note-summary-tab')).toBeUndefined()
  expect(find(tree, 'note-transcript-toggle')!.props['data-working']).toBe(true)
  expect(renderToStaticMarkup(find(tree, TranscriptionControl)!)).toContain('aria-label="Stop transcription"')
  meeting = { ...meeting, transcriptionPending: false, transcriptionState: 'done' }
  meetingChanged(); await render(); await render()
  expect(find(tree, 'note-summary-tab')!.props['data-working']).toBe(true)
})

it('a tab they pick during Transcribing… is never changed for them', async () => {
  meeting.state = 'recording'; notes = { ...notes, status: 'idle' }; requested = undefined
  await render(); await render()
  session.stop(meeting.id, true)
  meeting = { ...meeting, state: 'stopped' }; meetingChanged(); await render(); await render()
  notesChanged({ ...notes, status: 'waiting', step: 'transcribing' }); await render(); await render()
  ;(find(tree, 'note-transcript-toggle')!.props.onClick as (e: { detail: number }) => void)({ detail: 1 }); await render(); await render()
  for (const next of [{ status: 'waiting' }, { status: 'writing', draft: '## Plan' }, { status: 'done', enhanced: '## Plan', draft: '' }] as const) {
    notesChanged({ ...notes, ...next }); await render(); await render()
    expect(find(tree, 'note-transcript-toggle')!.props['aria-selected']).toBe(true)
  }
})

it('fades an arriving status and keeps the Stop action inert during exit', async () => {
  motionMode.reduced = false; vi.useFakeTimers()
  meeting.state = 'recording'; notes.status = 'idle'
  await render(); await render()
  session.stop(meeting.id, false)
  meeting = { ...meeting, state: 'stopped' }; meetingChanged()
  notesChanged({ ...notes, status: 'waiting', step: 'transcribing' }); await render(); await render()
  expect(find(tree, TranscriptionControl)?.props.arriving).toBe(true)
  notesChanged({ ...notes, status: 'writing' }); await render(); await render()
  notesChanged({ ...notes, status: 'done' }); await render(); await render()
  const status = find(tree, TranscriptionControl)!
  expect(renderToStaticMarkup(status)).toContain('aria-label="Stop summarizing"')
  expect(renderToStaticMarkup(status)).toContain('aria-hidden="true"')
  expect(renderToStaticMarkup(status)).toContain('inert=""')
  vi.advanceTimersByTime(239); await render()
  expect(find(tree, TranscriptionControl)).toBeDefined()
  vi.advanceTimersByTime(1); await render(); await render()
  expect(find(tree, TranscriptionControl)).toBeUndefined()
})

it('stopped from the pill: Summary first appears selected when queued for generation', async () => {
  notes.status = 'idle'; requested = undefined
  await render(); await render()
  notesChanged({ ...notes, status: 'waiting', step: 'transcribing' }); await render(); await render()
  expect(find(tree, 'note-summary-tab')).toBeUndefined()
  expect(find(tree, 'note-transcript-toggle')!.props['aria-selected']).toBe(true)
  notesChanged({ ...notes, status: 'waiting' }); await render(); await render()
  expect(find(tree, 'note-summary-tab')!.props['aria-selected']).toBe(true)
})

it('updates generation availability for typed notes, existing summaries, and Trash', async () => {
  notes.status = 'empty'; requested = undefined
  await render(); await render()
  expect(find(tree, NoteMenu)?.props.generation).toBeUndefined()
  ;(find(tree, 'note-notes-tab')!.props.onClick as (e: { detail: number }) => void)({ detail: 0 }); await render()
  ;(find(tree, 'note-mine')!.props.onChange as (md: string) => void)('Keep the release small.'); await render()
  expect(find(tree, NoteMenu)?.props.generation).toMatchObject({ label: 'Generate summary', reason: undefined })
  notesChanged({ ...notes, enhanced: '## Plan', status: 'done' }); await render()
  expect(find(tree, NoteMenu)?.props.generation).toMatchObject({ label: 'Regenerate summary' })
  meeting.trashedAt = 1; meetingChanged(); await render(); await render()
  expect(find(tree, NoteMenu)?.props.generation).toBeUndefined()
})

it('keeps both editors on the page across tabs and drops stale page history when an agent replaces a side', async () => {
  notes = { ...notes, mine: 'Saved notes', enhanced: 'Saved summary', status: 'done' }
  await render(); await render()
  const mine = find(tree, 'note-mine')!
  const { history } = mine.props.pageUndo as import('../src/renderer/src/components/Editor').EditorPageUndo
  expect(find(tree, 'Enhanced')).toBeDefined()
  const run = vi.fn(() => true)
  history.register('mine', { read: () => 'Local typing', focus: vi.fn(), run })
  history.change('mine', 'Saved notes', 'Local typing', 1)
  ;(mine.props.onChange as (md: string) => void)('Local typing'); await render()
  notesChanged({ ...notes, mine: 'Agent text', replaced: { side: 'mine', from: 'Saved notes' } }); await render()
  expect(find(tree, 'note-mine')!.props.markdown).toBe('Local typing')
  expect(history.run('undo')).toBe(false)
  expect(run).not.toHaveBeenCalled()
  ;(find(tree, 'note-summary-tab')!.props.onClick as (e: { detail: number }) => void)({ detail: 0 }); await render()
  expect(find(tree, 'note-mine')!.props.pageUndo).toMatchObject({ history, field: 'mine' })
  expect(find(tree, 'Enhanced')!.props.pageUndo).toMatchObject({ history, field: 'enhanced' })
})

it('keeps a live transcript arrival over an older empty read, and refreshes after hidden lines change', async () => {
  notes.status = 'empty'; requested = undefined
  let resolve!: (lines: []) => void
  transcriptGet.mockImplementationOnce(() => new Promise(r => { resolve = r }))
  await render(); await render()
  segmentChanged({ meetingId: meeting.id, text: 'Release on Tuesday.' })
  resolve([]); await render(); await render()
  expect(find(tree, NoteMenu)?.props.generation).toMatchObject({ label: 'Generate summary' })
  expect(transcriptGet).toHaveBeenCalledWith(meeting.id, { last: 1 })
  transcriptChanged(meeting.id); await render(); await render()
  expect(find(tree, NoteMenu)?.props.generation).toBeUndefined()
})

it('waits for the first notes model but allows generation during an optional upgrade', async () => {
  notes = { ...notes, status: 'done', enhanced: '## Plan' }; requested = undefined
  await render(); await render()
  setupChanged({ phase: 'ready', fraction: 1, notesDownloading: true }); await render()
  expect(find(tree, NoteMenu)?.props.generation).toMatchObject({ reason: 'Waiting for Yogurt AI to download' })
  setupChanged({ phase: 'ready', fraction: 1, notesUpgradeDownloading: true }); await render()
  expect(find(tree, NoteMenu)?.props.generation).toMatchObject({ reason: undefined })
  setupChanged({ phase: 'ready', fraction: 1, notesError: 'Download failed' }); await render()
  expect(find(tree, NoteMenu)?.props.generation).toMatchObject({ reason: 'Waiting for Yogurt AI to download' })
})


it.each(['saved-transcript', 'finishing-transcript', 'summary'])('the %s status uses its existing cancellation path', async phase => {
  notes.status = phase === 'summary' ? 'writing' : 'waiting'
  if (phase === 'finishing-transcript') notes.step = 'transcribing'
  if (phase === 'saved-transcript') meeting.transcriptionState = 'transcribing'
  await render(); await render()
  ;(find(tree, TranscriptionControl)!.props.onStop as () => void)()
  expect(phase === 'saved-transcript' ? stopTranscription : stopSummary).toHaveBeenCalledExactlyOnceWith(meeting.id)
  expect(phase === 'saved-transcript' ? stopSummary : stopTranscription).not.toHaveBeenCalled()
  expect(resume).not.toHaveBeenCalled()
})

it.each([false, true])('keeps tab descriptions in step with the header from the first Stop render through completion (reduced motion=%s)', async reduced => {
  vi.useFakeTimers(); motionMode.reduced = reduced
  meeting.state = 'recording'; notes.status = 'idle'
  await render(); await render()
  const check = (phase: 'transcribing' | 'summarizing' | null) => {
    const control = find(tree, TranscriptionControl)
    expect(!!control).toBe(!!phase)
    if (phase) expect(renderToStaticMarkup(control!)).toContain(phase === 'summarizing' ? 'aria-label="Stop summarizing"' : 'aria-label="Stop transcription"')
    if (phase === 'transcribing') expect(find(tree, 'note-summary-tab')).toBeUndefined()
    expect(find(tree, 'note-transcript-toggle')!.props['aria-describedby']).toBe(phase === 'transcribing' ? 'note-transcript-phase' : undefined)
    if (find(tree, 'note-summary-tab')) {
      expect(find(tree, 'note-summary-phase')?.props.children).toBe(phase === 'summarizing' ? 'Summarizing…' : phase === 'transcribing' ? 'Transcribing…' : undefined)
    }
    for (const tab of ['note-transcript-toggle', 'note-summary-tab']) {
      const node = find(tree, tab)
      if (!node) continue
      const active = phase === (tab === 'note-summary-tab' ? 'summarizing' : 'transcribing')
      expect(!!node.props['data-working']).toBe(active && !control?.props.leaving)
      expect(renderToStaticMarkup(node)).not.toContain('chat-step')
    }
  }
  check(null)
  session.stop(meeting.id, false)
  await render(); check('transcribing')
  meeting = { ...meeting, state: 'stopped', stopSavePending: true }
  meetingChanged(); await render(); await render(); check('transcribing')
  delete meeting.stopSavePending; meetingChanged()
  notes = { ...notes, status: 'waiting', step: 'transcribing' }; notesChanged(notes)
  await render(); await render(); check('transcribing')
  notes = { ...notes, status: 'writing', step: undefined }; notesChanged(notes)
  await render(); await render(); check('summarizing')
  notes = { ...notes, status: 'done', enhanced: 'Finished' }; notesChanged(notes)
  await render(); check(reduced ? null : 'summarizing')
  vi.advanceTimersByTime(motion.surface); await render(); check(null)
})

it.each(['transcribing', 'queued', 'waiting-model', 'waiting-recording'] as const)('sends Resume immediately during %s so main can cancel the old work', async transcriptionState => {
  meeting.transcriptionState = transcriptionState
  await render(); await render()
  ;(find(tree, 'note-resume')!.props.onPrimary as () => void)(); await render(); await render(); await render()
  expect(resume).toHaveBeenCalledExactlyOnceWith(meeting.id)
  expect(stopTranscription).not.toHaveBeenCalled()
  expect(find(tree, 'note-resume-failed')).toBeUndefined()
  expect(find(tree, 'note-transcript-toggle')!.props['data-working']).toBeUndefined()
})

it.each([
  { label: 'after Stop', transcriptionState: 'transcribing' },
  { label: 'Transcribe again', transcriptionState: 'queued', transcriptionAgain: true },
  { label: 'an imported recording', transcriptionState: 'preparing', source: 'audio-file' },
  { label: 'waiting for the model', transcriptionState: 'waiting-model' },
  { label: 'waiting for another recording', transcriptionState: 'waiting-recording' },
] as const)('describes transcript work during $label without requiring a Summary tab', async ({ label: _label, ...work }) => {
  meeting = { ...meeting, ...work }; notes.status = 'idle'
  await render(); await render()
  const tab = find(tree, 'note-transcript-toggle')!
  expect(tab.props['data-working']).toBe(true)
  expect(tab.props['aria-describedby']).toBe('note-transcript-phase')
  expect(find(tree, 'note-transcript-phase')!.props).toMatchObject({ hidden: true, children: 'Transcribing…' })
  expect(find(tree, 'note-summary-tab')).toBeUndefined()
})

it.each([undefined, null, 'manual', 'stopped', 'error', 'done'] as const)('has no transcript working mark or description when transcription is %s', async transcriptionState => {
  meeting.transcriptionState = transcriptionState; notes.status = 'idle'
  await render(); await render()
  const tab = find(tree, 'note-transcript-toggle')!
  expect(tab.props['data-working']).toBeUndefined()
  expect(tab.props['aria-describedby']).toBeUndefined()
  expect(find(tree, 'note-transcript-phase')).toBeUndefined()
})

it.each(['transcribing', 'queued', 'waiting-model', 'waiting-recording'] as const)('does not mark a live recording as transcript work even when %s', async transcriptionState => {
  meeting = { ...meeting, state: 'recording', transcriptionState }; notes.status = 'idle'
  await render(); await render()
  const tab = find(tree, 'note-transcript-toggle')!
  expect(tab.props['data-working']).toBeUndefined()
  expect(tab.props['aria-describedby']).toBeUndefined()
  expect(find(tree, 'note-transcript-phase')).toBeUndefined()
})

it.each(['waiting', 'writing', 'failed', 'empty', 'stopped', 'done'] as const)('the header action for %s offers Resume independently of the processing status', async status => {
  notes.status = status; requested = undefined
  await render(); await render()
  const busy = status === 'waiting' || status === 'writing'
  const button = find(tree, 'note-resume')!
  expect(button.props.primaryBusy).toBe(false)
  expect(button.props.primaryLabel).toBe('Resume recording')
  expect(button.props.primaryTitle).toBe('Resume recording in this note')
  expect(!!find(tree, TranscriptionControl)).toBe(busy)
  const summary = find(tree, 'note-summary-tab')!
  expect(summary.props['aria-label']).toBeUndefined()
  expect(renderToStaticMarkup(summary)).toContain('Summary')
  expect(summary.props['aria-describedby']).toBe(busy ? 'note-summary-phase' : undefined)
  const phase = find(tree, 'note-summary-phase')
  expect(phase?.props.hidden).toBe(busy ? true : undefined)
  expect(phase?.props.children).toBe(status === 'waiting' ? 'Preparing…' : status === 'writing' ? 'Summarizing…' : undefined)
  expect(!!summary.props['data-working']).toBe(busy)
  ;(button.props.onPrimary as () => void)()
  await render(); await render()
  await render()
  expect(resume).toHaveBeenCalledExactlyOnceWith(meeting.id)
  expect(stopSummary).not.toHaveBeenCalled()
})

it.each([
  ['by hand', 'idle', { state: 'stopped', summaryManual: true }],
  ['stopped summary', 'stopped', { state: 'done' }],
  ['stopped summary after relaunch', 'idle', { state: 'done' }],
  ['stopped pass', 'stopped', { state: 'done', transcriptionPending: true, transcriptionState: 'stopped', summaryManual: true }],
  ['stopped pass after relaunch', 'idle', { state: 'done', transcriptionPending: true, transcriptionState: 'stopped', summaryManual: true }],
] as const)('offers the same primary Generate summary action for %s', async (_, status, saved) => {
  meeting = { ...meeting, ...saved }
  notes = { ...notes, status, mine: 'Keep this decision.' }
  const writeAgain = vi.fn()
  window.yogurt.notes.writeAgain = writeAgain
  await render(); await render()
  expect(find(tree, 'note-summary-tab')).toBeDefined()
  expect(find(tree, TranscriptionControl)).toBeUndefined()
  ;(find(tree, 'note-summary-tab')!.props.onClick as (e: { detail: number }) => void)({ detail: 0 })
  await render()
  expect(find(tree, 'note-summary-tab')!.props['aria-selected']).toBe(true)
  const empty = ManualSummary(find(tree, ManualSummary)!.props as Parameters<typeof ManualSummary>[0])
  const html = renderToStaticMarkup(empty)
  expect(find(empty, 'summary-manual')).toBeDefined()
  expect(html).toContain('empty-tile')
  expect(html).toContain('You can generate a summary when you are ready.')
  expect(html).not.toMatch(/role="status"|aria-busy="true"/)
  const button = find(empty, 'workspace-button primary')!
  expect(button.props).toMatchObject({ type: 'button', disabled: false, children: 'Generate summary' })
  ;(button.props.onClick as () => void)()
  await render()
  expect(writeAgain).toHaveBeenCalledExactlyOnceWith(meeting.id, undefined)
  meeting = { ...meeting, state: 'recording' }; meetingChanged()
  await render(); await render()
  expect(find(tree, 'note-summary-tab')).toBeUndefined()
})

it('keeps a saved summary in the editor when a rewrite is stopped', async () => {
  meeting = { ...meeting, state: 'done', summaryManual: true }
  notes = { ...notes, status: 'stopped', enhanced: 'Saved text.', mine: 'Keep this decision.' }
  await render(); await render()
  expect(find(tree, ManualSummary)).toBeUndefined()
  expect(find(tree, 'Enhanced')!.props).toMatchObject({ presentation: 'saved', notes: { enhanced: 'Saved text.' } })
})

it.each(['stopped', 'idle'] as const)('keeps generation disabled when the pass stopped before any words were saved (%s)', async status => {
  meeting = { ...meeting, state: 'done', transcriptionPending: true, transcriptionState: 'stopped', summaryManual: true }
  notes.status = status
  await render(); await render()
  expect(find(tree, 'note-summary-tab')).toBeDefined()
  expect(find(tree, ManualSummary)?.props.disabled).toBe(true)
  expect(find(tree, NoteMenu)?.props.generation).toBeUndefined()
})

it('offers generation after relaunch for a completed transcript without typed notes', async () => {
  meeting = { ...meeting, state: 'done' }
  notes.status = 'idle'
  await render(); await render()
  expect(find(tree, 'note-summary-tab')).toBeUndefined()
  segmentChanged({ meetingId: meeting.id, text: 'Keep this decision.' })
  await render()
  expect(find(tree, 'note-summary-tab')).toBeDefined()
  expect(find(tree, ManualSummary)?.props.disabled).toBe(false)
})

it('disables Generate summary while the model is unavailable after Stop', async () => {
  meeting = { ...meeting, state: 'done' }
  notes = { ...notes, status: 'stopped', mine: 'Keep this decision.' }
  const writeAgain = vi.fn()
  window.yogurt.notes.writeAgain = writeAgain
  await render(); await render()
  setupChanged({ phase: 'ready', fraction: 1, notesDownloading: true }); await render()
  const empty = find(tree, ManualSummary)!
  expect(empty.props.disabled).toBe(true)
  ;(empty.props as Parameters<typeof ManualSummary>[0]).onGenerate()
  await render()
  expect(writeAgain).not.toHaveBeenCalled()
  setupChanged({ phase: 'ready', fraction: 1 }); await render()
  expect(find(tree, ManualSummary)!.props.disabled).toBe(false)
})

it.each([false, true])('the note overflow offers recording controls only without a visible toolbar recorder (paused=%s)', async paused => {
  meeting.state = 'recording'; meeting.paused = paused || undefined; requested = undefined; notes.status = 'idle'
  await render(); await render()
  expect(find(tree, NoteMenu)!.props.recordingActions).toBeUndefined()
  toolbarRecorder = false
  await render()
  const actions = find(tree, NoteMenu)!.props.recordingActions as { paused: boolean; pause: () => void; stop: (pointer: boolean) => void }
  expect(actions.paused).toBe(paused)
  actions.pause(); await render(); await render()
  expect(setPaused).toHaveBeenCalledExactlyOnceWith(meeting.id, !paused)
  expect((find(tree, NoteMenu)!.props.recordingActions as { paused: boolean }).paused).toBe(!paused)
  expect(resume).not.toHaveBeenCalled()
  actions.stop(false); await render()
  expect(window.yogurt.meetings.stop).toHaveBeenCalledExactlyOnceWith(meeting.id)
  expect(find(tree, TranscriptionControl)).toBeDefined()
  expect(find(tree, 'note-resume')).toBeDefined()
  expect(find(tree, NoteMenu)!.props.recordingActions).toBeUndefined()
})
it('a meeting stopped while it was finished off shows no status, Continue transcription on its transcript and Generate summary on its summary', async () => {
  // as the main process leaves it: the transcription stopped as a stopped saved recording is, the summary stopped
  meeting = { ...meeting, state: 'done', transcriptionPending: true, transcriptionState: 'stopped', summaryManual: true }
  notes = { ...notes, status: 'stopped', enhanced: null }; requested = undefined
  transcriptGet.mockResolvedValue([{ id: 1, meetingId: meeting.id, track: 'them', startMs: 0, endMs: 900, text: 'We ship Tuesday.', speaker: null }])
  window.yogurt.audio.tracks = async () => ['me', 'them']
  const run = vi.fn(async () => true), writeAgain = vi.fn()
  Object.assign(window.yogurt.transcript, { run }); window.yogurt.notes.writeAgain = writeAgain
  await render(); await render()
  expect(find(tree, TranscriptionControl)).toBeUndefined()
  ;(find(tree, 'note-transcript-toggle')!.props.onClick as (event: { detail: number }) => void)({ detail: 0 })
  await render()
  const transcript = find(tree, 'Transcript')!.props as { notice: TranscriptNotice; processing: boolean }
  expect(transcript.processing).toBe(false)
  expect(transcript.notice).toMatchObject({ kind: 'transcribe', state: 'stopped', disabled: false })
  const notice = renderToStaticMarkup(TranscriptionNotice({ notice: transcript.notice, centered: false, hasLines: true }))
  expect(notice).toContain('Transcription stopped.')
  expect(notice).toContain('Continue transcription')
  ;(transcript.notice as Extract<TranscriptNotice, { kind: 'transcribe' }>).run()
  await render()
  expect(run).toHaveBeenCalledExactlyOnceWith(meeting.id, false, undefined, undefined)
  // the summary side, and the menu: Generate summary, not held back by the stopped transcript
  ;(find(tree, 'note-summary-tab')!.props.onClick as (event: { detail: number }) => void)({ detail: 0 })
  await render()
  expect(find(tree, ManualSummary)!.props.disabled).toBe(false)
  expect(find(tree, NoteMenu)!.props.generation).toMatchObject({ reason: undefined })
  ;(find(tree, ManualSummary)!.props as Parameters<typeof ManualSummary>[0]).onGenerate()
  await render()
  expect(writeAgain).toHaveBeenCalledExactlyOnceWith(meeting.id, undefined)
})

it('keeps Summary hidden for a stopped deferred transcription until the transcript is whole', async () => {
  meeting = { ...meeting, state: 'done', transcriptionPending: true, transcriptionState: 'stopped', summaryManual: true, transcriptionDeferred: true }
  notes = { ...notes, status: 'idle', mine: 'Keep this decision.' }
  await render(); await render()
  expect(find(tree, 'note-summary-tab')).toBeUndefined()
})

it('a stopped note keeps active-session controls out of its overflow', async () => {
  requested = undefined; notes.status = 'done'
  await render(); await render()
  expect(find(tree, NoteMenu)!.props.recordingActions).toBeUndefined()
})

it.each([
  [{ notesDownloading: true, notesFraction: .4 }, 'model-download', 'Waiting for Yogurt AI to download'],
  [{ notesError: 'Offline' }, 'model-error', 'AI download stopped'],
] as const)('keeps summary status consistent while the model is unavailable (%j)', async (setup, activity, label) => {
  notes = { ...notes, status: 'waiting', step: 'loading', enhanced: 'Previous version' }
  await render(); await render()
  setupChanged({ phase: 'ready', fraction: 1, ...setup } as SetupState)
  await render(); await render()
  expect(find(tree, TranscriptionControl)).toBeUndefined()
  // Downloads and failures already have the shared NotesSetup title-bar status.
  expect(find(tree, 'note-summary-phase')!.props.children).toBe(label)
  expect(find(tree, 'Enhanced')!.props).toMatchObject({ activity, setup: { ...setup }, presentation: 'waiting' })
  expect(find(tree, 'ShareMenu')!.props.summaryLabel).toBe(label)
  expect(find(tree, NoteMenu)!.props.generation).toMatchObject({ reason: label })
})

it('shows active transcription ahead of stale model loading information on every summary surface', async () => {
  meeting = { ...meeting, transcriptionState: 'transcribing' }
  notes = { ...notes, status: 'waiting', step: 'loading' }
  await render(); await render()
  setupChanged({ phase: 'ready', fraction: 1, notesError: 'Offline' })
  await render(); await render()
  expect(find(tree, TranscriptionControl)!.props).toMatchObject({ state: 'transcribing' })
  expect(find(tree, 'note-summary-tab')).toBeUndefined()
  expect(find(tree, 'note-transcript-toggle')!.props['data-working']).toBe(true)
  expect(find(tree, 'ShareMenu')!.props.summaryLabel).toBe('Transcribing…')
})

it.each([
  [{}, 'Preparing…'],
  [{ step: 'queued' }, 'Waiting for another task to finish'],
  [{ held: 'dictation' }, 'Waiting for dictation to finish'],
  [{ step: 'recording' }, 'Waiting for recording to stop'],
  [{ step: 'backlog' }, 'Waiting for transcription to catch up'],
  [{ step: 'loading' }, 'Loading the model…'],
  [{ reading: 'transcript' }, 'Reading the transcript'],
  [{ reading: 'notes' }, 'Reading your notes'],
  [{ status: 'writing' }, 'Summarizing'],
] satisfies [Partial<NoteView>, string][])('shows the same message in the toolbar and Summary and keeps Stop available for %j', async (patch, label) => {
  notes = { ...notes, status: 'waiting', enhanced: 'Previous version', ...patch }
  await render(); await render()
  const control = find(tree, TranscriptionControl)!
  const toolbar = renderToStaticMarkup(control)
  const panel = renderToStaticMarkup(find(tree, 'Enhanced')!)
  expect(toolbar).toContain('aria-label="Stop summarizing"')
  expect(toolbar).toContain('>' + label + '<')
  expect(toolbar).not.toContain('>Waiting<')
  expect(panel).toContain('>' + label + '</span></p>')
  expect(panel).not.toContain('Previous version')
  expect(!!find(tree, 'note-summary-tab')!.props['data-working']).toBe(!label.startsWith('Waiting'))
  const description = label === 'Summarizing' ? 'Summarizing…' : label
  expect(find(tree, 'note-summary-phase')!.props.children).toBe(description)
  expect(find(tree, 'ShareMenu')!.props.summaryLabel).toBe(description)
  expect(find(tree, NoteMenu)!.props.generation).toMatchObject({ reason: description })
  ;(control.props.onStop as () => void)()
  expect(stopSummary).toHaveBeenCalledExactlyOnceWith(meeting.id)
  expect(stopTranscription).not.toHaveBeenCalled()
})

it('keeps the range count in the Summary tab while the toolbar names the work', async () => {
  notes = { ...notes, status: 'writing', reading: { current: 2, parts: [
    { startMs: 0, endMs: 60_000, name: 'Schedule' }, { startMs: 61_000, endMs: 120_000 },
  ] } }
  await render(); await render()
  const toolbar = renderToStaticMarkup(find(tree, TranscriptionControl)!)
  const panel = renderToStaticMarkup(find(tree, 'Enhanced')!)
  expect(toolbar).toContain('>Reading the transcript<')
  expect(toolbar).not.toContain('Part 2 of 2')
  expect(panel).toContain('>Part 2 of 2<')
  expect(panel).toContain('Schedule')
  expect(panel).not.toContain('Summarizing')
})

it('keeps the reason through the toolbar exit after stopping a held summary', async () => {
  motionMode.reduced = false
  vi.useFakeTimers()
  notes = { ...notes, status: 'waiting', step: 'queued', enhanced: 'Previous version' }
  await render(); await render()
  notesChanged({ ...notes, status: 'stopped', step: undefined }); await render()
  const toolbar = renderToStaticMarkup(find(tree, TranscriptionControl)!)
  expect(toolbar).toContain('>Waiting for another task to finish<')
  expect(toolbar).not.toContain('data-icon="Loader"')
  expect(find(tree, 'note-summary-phase')!.props.children).toBe('Waiting for another task to finish')
  vi.advanceTimersByTime(motion.surface); await render()
  expect(find(tree, TranscriptionControl)).toBeUndefined()
})

it('replaces a dictation hold with the current activity when reading resumes', async () => {
  notes = { ...notes, status: 'waiting', held: 'dictation' }
  await render(); await render()
  expect(renderToStaticMarkup(find(tree, TranscriptionControl)!)).toContain('>Waiting for dictation to finish<')
  notesChanged({ ...notes, held: undefined, reading: 'transcript' }); await render(); await render()
  const toolbar = renderToStaticMarkup(find(tree, TranscriptionControl)!)
  expect(toolbar).toContain('>Reading the transcript<')
  expect(toolbar).not.toContain('Waiting')
  expect(find(tree, 'note-summary-tab')!.props['data-working']).toBe(true)
})

it('explains a dictation hold after Stop and leaves a separate transcription alone', async () => {
  const reason = 'Waiting for dictation to finish'
  notes = { ...notes, status: 'waiting', step: 'transcribing', mine: 'My notes.' }
  await render(); await render()
  const transcribing = () => {
    expect(find(tree, TranscriptionControl)!.props).toMatchObject({ state: 'transcribing' })
    expect(find(tree, TranscriptionControl)!.props.waiting).toBeUndefined()
    expect(find(tree, 'note-transcript-toggle')!.props['data-working']).toBe(true)
    expect(find(tree, 'note-transcript-phase')!.props.children).toBe('Transcribing…')
    expect(find(tree, NoteMenu)!.props.generation).toMatchObject({ reason: 'Transcribing…' })
    expect((find(tree, NoteMenu)!.props.transcription as { reason?: string }).reason).toBe('Transcribing…')
  }
  transcribing()
  notesChanged({ ...notes, held: 'dictation' }); await render(); await render()
  expect(find(tree, TranscriptionControl)!.props).toMatchObject({ state: 'transcribing', waiting: reason })
  expect(find(tree, 'note-transcript-toggle')!.props['data-working']).toBeUndefined()
  expect(find(tree, 'note-transcript-phase')!.props.children).toBe(reason)
  expect(find(tree, NoteMenu)!.props.generation).toMatchObject({ reason })
  expect((find(tree, NoteMenu)!.props.transcription as { reason?: string }).reason).toBe(reason)
  // Stop is what it was
  ;(find(tree, TranscriptionControl)!.props.onStop as () => void)()
  expect(stopSummary).toHaveBeenCalledExactlyOnceWith(meeting.id)
  expect(stopTranscription).not.toHaveBeenCalled()
  // a saved recording being transcribed is work of its own: it is shown as it always was
  meeting = { ...meeting, transcriptionState: 'transcribing' }; meetingChanged(); await render(); await render()
  expect(find(tree, TranscriptionControl)!.props.waiting).toBeUndefined()
  expect(find(tree, 'note-transcript-toggle')!.props['data-working']).toBe(true)
  expect(find(tree, 'note-transcript-phase')!.props.children).toBe('Transcribing…')
  meeting = { ...meeting, transcriptionState: undefined }; meetingChanged()
  notesChanged({ ...notes }); await render(); await render()
  transcribing()
})

it('passes the picked speech model through the note action and marks the transcript model', async () => {
  meeting = { ...meeting, state: 'done', transcribedWith: 'file:custom.bin' }; notes.status = 'idle'
  transcriptGet.mockResolvedValue([{ id: 1, meetingId: meeting.id, track: 'them', startMs: 0, endMs: 900, text: 'Saved words', speaker: null }])
  window.yogurt.audio.tracks = async () => ['them']
  const run = vi.fn(async () => true); Object.assign(window.yogurt.transcript, { run })
  await render(); await render()
  ;(find(tree, 'note-transcript-toggle')!.props.onClick as (e: { detail: number }) => void)({ detail: 0 })
  await render()
  const menu = find(tree, 'SpeechModelMenu')!
  expect(menu.props).toMatchObject({ current: 'file:custom.bin', disabled: false })
  expect(await (menu.props.transcribe as (model: string) => Promise<boolean>)('whisper-large-v3-turbo-q5_0')).toBe(true)
  expect(run).toHaveBeenCalledExactlyOnceWith(meeting.id, true, undefined, 'whisper-large-v3-turbo-q5_0')
})
it.each(['recording', 'no audio'])('hides the speech model picker with %s', async reason => {
  meeting.state = reason === 'recording' ? 'recording' : 'done'; notes.status = 'idle'
  transcriptGet.mockResolvedValue([{ id: 1, meetingId: meeting.id, track: 'them', startMs: 0, endMs: 900, text: 'Saved words', speaker: null }])
  window.yogurt.audio.tracks = async () => reason === 'recording' ? ['them'] : []
  await render(); await render()
  ;(find(tree, 'note-transcript-toggle')!.props.onClick as (e: { detail: number }) => void)({ detail: 0 })
  await render()
  expect(find(tree, 'SpeechModelMenu')).toBeUndefined()
})
