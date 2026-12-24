import { ActionTooltip } from '../components/ActionTooltip'
import { PreparedRecording, usePreCall } from '../components/PreparedRecording'
import { InlineError, ReadError } from '../components/InlineError'
import { noteTranscriptNotice, TranscriptionControl } from '../components/Transcription'
import { stoppedAfterRecording, transcriptionBusy, type TranscriptionState } from '../../../shared/transcription'
import { citationTargetIndex } from '../../../shared/citations'
import { hasText, mdToDoc } from '../../../shared/markdown'
import { NoteReadingPane } from '../components/NoteReadingPane'
import type { LibrarySource } from '../../../shared/types'
import { createPortal, flushSync } from 'react-dom'
import { Loading } from '../components/Loading'
import { LoadingContent } from '../components/LoadingContent'
import { motion, usePopoverPresence, useReducedMotion } from '../motion'
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { useBoundaryTime } from '../dates'
import { resumesNote } from '../../../shared/agendaNote'
import { rememberScrollPositions, useScrollMemory } from '../useScrollMemory'
import { RotateCcw, Trash2, X, FileText, Loader } from '../components/Icons'
import { attendeeMembership } from '../../../shared/people'
import type { MeetingView, NoteSaveResult, NoteSide, NoteView, SetupState } from '../../../shared/types'
import { t } from '../../../shared/i18n'
import { osWords } from '../keys'
import { Modal, ModalClose } from '../components/Modal'
import { NotesModelWait } from '../components/NotesModelWait'
import { SummaryWaiting } from '../components/SummaryWaiting'
import { Editor, type EditorPageUndo } from '../components/Editor'
import { connectPageUndo, PageUndo } from '../pageUndo'
import { mergeNoteView } from '../noteMerge'
import { Transcript } from '../components/Transcript'
import { Ask } from '../components/Chat'
import { MicFeedback } from '../components/MicToggle'
import { useRecordingControls } from '../useRecordingControls'
import { RecorderContext } from '../recorder'
import { ShareMenu } from '../components/ShareMenu'
import { NoteMenu, summaryAction } from '../components/NoteMenu'
import { DeleteNote } from '../components/DeleteNote'
import { openAudioUpload } from '../components/AudioUpload'
import { moveToTrash, toasts } from '../components/TrashToast'
import { summaryActivity, summaryActivityLabel, summaryHold, summaryPresentation, summaryStep, type SummaryStep } from '../summaryPresentation'
import { useSmoothText } from '../useSmoothText'
import { NoteAutosave, registerAutosave } from '../noteAutosave'
import { People } from '../components/People'
import { NoteDate } from '../components/NoteDate'
import { StartRecording } from '../components/StartRecording'
import { SpokenMenu } from '../components/SpokenMenu'
import { SpeechModelMenu } from '../components/SpeechModelMenu'
import type { Spoken } from '../../../shared/spoken'
import { RecordingHint } from '../components/RecordingHint'
import { FolderChip, FolderPicker, type FolderSuggestion } from '../components/FolderPicker'
import { FolderName } from '../components/FolderDialogs'

/** A revision is dirty until main acknowledges it; failed text also remains there across navigation/reload. */
function useAutosave(id: string, side: NoteSide, text: string, saved?: NoteSaveResult) {
  const [, redraw] = useState(0)
  const saver = useMemo(() => new NoteAutosave(
    (edit) => side === 'mine' ? window.yogurt.notes.setMine(id, edit.text, edit.revision) : window.yogurt.notes.setEnhanced(id, edit.text, edit.revision),
    (edit) => window.yogurt.notes.flushSync(id, side, edit.text, edit.revision),
  ), [id, side])
  saver.seed(text, saved)
  useEffect(() => { saver.changed = () => redraw((n) => n + 1); return registerAutosave(saver) }, [saver])
  return { change: (md: string) => saver.change(md), flush: () => saver.flush(), status: saver.status, reason: saver.reason }
}

const readingViews = new Map<string, { primary: 'transcript' | 'notes'; view: 'mine' | 'enhanced' }>()

function TabLabel({ children }: { children: string }) {
  return <span className="note-tab-label" data-label={children}>{children}</span>
}

function TabLoader() {
  return <span className="note-tab-loader" aria-hidden="true"><Loader size={12} /></span>
}

/** A meeting keeps its reading tab when revisited; an explicit source or recording action can still switch it. */
export function Note({ id, onTitleChange, at, folderSuggestion, onSource, onResumeRequested }: {
  onSource: (s: LibrarySource, match?: string) => void
  id: string; onTitleChange: (meeting: Pick<MeetingView, 'id' | 'title'>) => void
  /** A citation target: null ms selects notes; seq identifies each Open action. */
  at?: { ms: number | null; match?: string; seq: number }
  folderSuggestion?: FolderSuggestion
  onResumeRequested?: () => void
}) {
  const pageUndo = useMemo(() => new PageUndo(), [id])
  useEffect(() => connectPageUndo(pageUndo), [pageUndo])
  const [meetingReadFailed, setMeetingReadFailed] = useState(false)
  const [notesReadFailed, setNotesReadFailed] = useState(false)
  const retryMeeting = useRef<() => void>(() => {})
  const retryNotes = useRef<() => void>(() => {})
  const retryRead = () => { if (meetingReadFailed) retryMeeting.current(); if (notesReadFailed) retryNotes.current() }
  const [m, setM] = useState<MeetingView>()
  useEffect(() => { if (m) onTitleChange({ id: m.id, title: m.title }) }, [m?.id, m?.title, onTitleChange])
  const [retryingStop, setRetryingStop] = useState(false)
  const [starting, setStarting] = useState(false)
  const [resumeQueued, setResumeQueued] = useState(false)
  const resuming = useRef(false)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const session = useContext(RecorderContext)
  const [pageActions, setPageActions] = useState<HTMLElement | null>(null)
  useLayoutEffect(() => {
    setPageActions(document.getElementById('workspace-note-actions'))
  }, [])
  const preCall = usePreCall(id)
  const [stopRequested, setFinishing] = useState(false)
  const [startFailed, setStartFailed] = useState(false)
  const [resumeConfirm, setResumeConfirm] = useState(false)
  const [resumeFailed, setResumeFailed] = useState(false)
  const controls = useRecordingControls(id, m?.state === 'recording' && !stopRequested, !!m?.paused)
  const { pausing, pauseFailed } = controls
  const [notes, setNotes] = useState<NoteView>()
  const [hasTranscript, setHasTranscript] = useState(false)
  const [setup, setSetup] = useState<SetupState>()
  useEffect(() => {
    let active = true, revision = 0
    setHasTranscript(false)
    const load = () => {
      const request = ++revision
      void window.yogurt.transcript.get(id, { last: 1 }).then(lines => {
        if (active && request === revision) setHasTranscript(lines.some(line => !!line.text.trim()))
      })
    }
    const off = window.yogurt.transcript.onSegment(line => { if (line.meetingId === id && line.text.trim()) { revision++; setHasTranscript(true) } })
    const changed = window.yogurt.transcript.onSpeakers(meetingId => { if (meetingId === id) load() })
    const replaced=window.yogurt.transcript.onReplaced?.(meetingId=>{if(meetingId===id)load()})
    load()
    return () => { active = false; off(); changed();replaced?.() }
  }, [id])
  useEffect(() => {
    let active = true, received = false
    const off = window.yogurt.setup.onState(state => { received = true; setSetup(state) })
    void window.yogurt.setup.state().then(state => { if (active && !received) setSetup(state) })
    return () => { active = false; off() }
  }, [])
  const [viewState, setView] = useState<'mine' | 'enhanced'>(() => readingViews.get(id)?.view ?? 'mine')
  const [finishRequested, requestFinish] = useState(false)
  const reducedMotion = useReducedMotion()
  const waitingForTranscript = !!m?.transcriptionDeferred && !!m.transcriptionPending
  const transcribing = transcriptionBusy(m?.transcriptionState)
  const summaryPending = notes?.status === 'waiting' || notes?.status === 'writing'
  // Live Stop queues a waiting note while speakers finish. Deferred transcripts arrive separately.
  const finishingTranscript = (notes?.status === 'waiting' && notes.step === 'transcribing') || (waitingForTranscript && summaryPending)
  const summaryState = notes ? summaryPresentation(notes, waitingForTranscript || transcribing || finishingTranscript || !!m?.stopSavePending) : 'saved'
  const hasContent = hasTranscript || !!notes?.mine.trim()
  // After relaunch a stopped first summary is idle on a done meeting. A stopped pass also has audio left to read.
  const manualSummary = summaryState === 'stopped' || (notes?.status === 'idle' && (
    stoppedAfterRecording(m) || ((m?.summaryManual || m?.state === 'done') && !m.transcriptionPending && hasContent)
  ))
  const hasEnhanced = m?.id === id && m.state !== 'prepared' && m.state !== 'recording' && !!notes
    && summaryState !== 'hidden' && (notes.status !== 'idle' || manualSummary)
  const finishing = stopRequested && !hasEnhanced
  const activity = transcribing || finishingTranscript ? 'transcribing' : summaryActivity(notes, setup)
  const modelWaiting = activity === 'model-error' || activity === 'model-download'
  const step = activity === 'summarizing' && notes ? summaryStep(notes) : undefined
  // A dictation can also hold the speaker pass before the summary begins.
  const hold = step?.phase === 'held' ? step.label : !transcribing && notes?.step === 'transcribing' ? summaryHold(notes) : undefined
  const summaryLabel = hold ?? (step && step.phase !== 'writing' ? step.label : summaryActivityLabel(activity))
  // Reduced motion selects Summary in the very render that first exposes its tab.
  const instantSummary = finishRequested && hasEnhanced && !waitingForTranscript && reducedMotion
  const view = instantSummary ? 'enhanced' : viewState
  /** the person picked a side themselves: it is never switched for them after that */
  const picked = useRef(readingViews.has(id))
  const typing = useRef(false)
  const [primaryState, setPrimary] = useState<'transcript' | 'notes'>(() => readingViews.get(id)?.primary ?? 'notes')
  // If recording removes the selected Summary tab, show Transcript in that same render.
  const primary = instantSummary ? 'notes' : view === 'enhanced' && !hasEnhanced ? 'transcript' : primaryState
  const readingScroll = useScrollMemory<HTMLDivElement>(`note/${id}/${view}`, !!m && !!notes && primary === 'notes')
  useEffect(() => { if (m && notes) readingViews.set(id, { primary, view }) }, [id, m, notes, primary, view])
  // only once the note and its meeting are both in: the render between them takes Transcript for the open tab while
  // Summary waits for the meeting, and would build its hidden panel for the rest of the visit
  const loaded = m?.id === id && !!notes
  const [transcriptVisited, setTranscriptVisited] = useState(loaded && primary === 'transcript')
  useEffect(() => { if (loaded && primary === 'transcript') setTranscriptVisited(true) }, [loaded, primary])
  const [tabPointer, setTabPointer] = useState(false)
  const primaryTabs = useRef<HTMLDivElement>(null)
  const transcriptButton = useRef<HTMLButtonElement>(null)
  const notesButton = useRef<HTMLButtonElement>(null)
  const summaryButton = useRef<HTMLButtonElement>(null)
  const [rewriteOpen, setRewriteOpen] = useState(false)
  const [editedHere, setEditedHere] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [namingFolder, setNamingFolder] = useState(false)
  /** the bounded reading area holds the chat beside the current view */
  const [transcriptToolbar, setTranscriptToolbar] = useState<HTMLDivElement | null>(null)
  const readingArea = useRef<HTMLDivElement>(null)
  const [chatAnchor, setChatAnchor] = useState<HTMLDivElement | null>(null)
  const [floating, setFloating] = useState<HTMLElement | null>(null)
  /** the notes as shown, for merging a new view from the app outside a state update */
  const current = useRef<NoteView | undefined>(undefined)
  const changeMine = useRef<(md: string) => void>(() => {})
  /** what the recorder has to say right now (a hint, a hiccup), shown under the note too */
  const recorder = session?.view?.meetingId === id ? session.view : null
  const hint = recorder?.note
  const sourceDone = useRef<number | undefined>(undefined)
  useEffect(() => {
    if (!at || !notes || !m || sourceDone.current === at.seq) return
    sourceDone.current = at.seq
    picked.current = true
    setPrimary(at.ms === null ? 'notes' : 'transcript')
    if (at.ms === null) {
      const inSummary = at.match && citationTargetIndex([notes.enhanced ?? ''], at.match) >= 0
      setView(hasEnhanced && (inSummary || !at.match) ? 'enhanced' : 'mine')
    }
  }, [at?.seq, notes, m, hasEnhanced])

  const togglePause = async () => {
    const next = await controls.togglePause()
    if (next) setM(next)
  }
  const stopRecording = (pointer: boolean) => {
    session?.stop(id, pointer)
  }
  useEffect(() => {
    if (session?.stopped?.id !== id) return
    requestFinish(true); picked.current = true; setView('mine'); setFinishing(true); setTabPointer(session.stopped.pointer)
  }, [id, session?.stopped])

  useEffect(() => {
    let version = 0
    const load = () => {
      const request = ++version
      void window.yogurt.meetings.get(id).then(value => {
        if (request !== version) return
        setMeetingReadFailed(!value)
        if (value) setM(value)
      }, () => { if (request === version) setMeetingReadFailed(true) })
    }
    setMeetingReadFailed(false); retryMeeting.current = load; load()
    const off = window.yogurt.meetings.onChange(load)
    return () => { version++; off() }
  }, [id])

  useEffect(() => {
    requestFinish(false)
    setTabPointer(false); setNotes(undefined); current.current = undefined; setView(readingViews.get(id)?.view ?? 'mine'); picked.current = readingViews.has(id); typing.current = false; setEditedHere(false); setRewriteOpen(false); setRenaming(false); setDeleting(false); setResumeConfirm(false); setResumeFailed(false)
    const show = (v: NoteView) => {
      const first = !current.current
      if (v.replaced) pageUndo.invalidate(v.replaced.side)
      // what they typed here is newer than any copy from the app; notes written again for new people replace it unless edited (noteMerge.ts)
      const { view, keptEdits, resaveMine } = mergeNoteView(current.current, v)
      if (keptEdits) window.yogurt.notes.keptEdits(id)
      current.current = view
      setNotes(view)
      // typed here while the phone changed My notes: both texts, saved as a new edit
      if (resaveMine) changeMine.current(view.mine)
      // A reopened failed draft is the useful place to resume, including Settings' Open note action.
      const failedSide = v.saves?.mine?.status === 'failed' ? 'mine' : v.saves?.enhanced?.status === 'failed' ? 'enhanced' : undefined
      if (first && failedSide) { picked.current = true; setView(failedSide); setPrimary('notes') }
      // Enhanced once there is something to show there, unless they chose, or are typing in their own notes
      if (v.status !== 'idle' && !picked.current && !typing.current) setView('enhanced')
    }
    let version = 0
    const off = window.yogurt.notes.onChange(v => { if (v.meetingId === id) { version++; setNotesReadFailed(false); show(v) } })
    const load = () => {
      const request = ++version
      void window.yogurt.notes.get(id).then(v => { if (request === version) { setNotesReadFailed(false); show(v) } },
        () => { if (request === version) setNotesReadFailed(true) })
    }
    setNotesReadFailed(false); retryNotes.current = load; load()
    return () => { version++; off() }
  }, [id])

  useEffect(() => { current.current = notes }, [notes])
  useEffect(() => {
    if (m?.state !== 'recording' && (m?.stopSavePending || m?.summaryManual || waitingForTranscript || notes?.status !== 'idle')) setFinishing(false)
  }, [m?.state, m?.stopSavePending, m?.summaryManual, waitingForTranscript, notes?.status])
  useEffect(() => {
    if (!finishRequested || !hasEnhanced || waitingForTranscript) return
    const enter = () => {
      pickTab('notes', 'enhanced', true)
      // A delayed summary must leave an open menu or another control's focus alone.
      const active = document.activeElement
      // a menu opened in the moment before (the record button's, from the keyboard) would close as focus left it
      if (document.querySelector('[role="menu"]')) return
      if (active === document.body || active?.closest('#workspace-actions') || primaryTabs.current?.contains(active)) summaryButton.current?.focus({ preventScroll: true })
    }
    if (reducedMotion) { enter(); return }
    const timer = setTimeout(enter, motion.micro)
    return () => clearTimeout(timer)
  }, [id, finishRequested, hasEnhanced, waitingForTranscript, reducedMotion])
  const mineSave = useAutosave(id, 'mine', notes?.mine ?? '', notes?.saves?.mine)
  changeMine.current = mineSave.change
  const enhancedSave = useAutosave(id, 'enhanced', notes?.enhanced ?? '', notes?.saves?.enhanced)

  useLayoutEffect(() => {
    const tabs = primaryTabs.current
    if (!tabs) return
    const position = () => {
      tabs.style.setProperty('--note-tools-width', `${tabs.clientWidth}px`)
      const active = (primary === 'transcript' ? transcriptButton : view === 'enhanced' && summaryButton.current ? summaryButton : notesButton).current
      if (!active) return
      const tab = active.getBoundingClientRect(), row = tabs.getBoundingClientRect()
      const x = getComputedStyle(tabs).direction === 'rtl' ? tab.right - row.right : tab.left - row.left
      tabs.style.setProperty('--tab-x', `${x}px`)
      tabs.style.setProperty('--tab-width', `${tab.width}px`)
    }
    position()
    const resize = new ResizeObserver(position)
    resize.observe(tabs)
    for (const button of [transcriptButton.current, notesButton.current, summaryButton.current]) if (button) resize.observe(button)
    return () => resize.disconnect()
  }, [primary, view, hasEnhanced, m?.state, notes?.status])

  const summarizing = finishing || summaryPending
  const resumeHandled = useRef(false)
  useEffect(() => {
    if (!onResumeRequested) { resumeHandled.current = false; return }
    if (resumeHandled.current || !m || !notes || starting || m.stopSavePending) return
    resumeHandled.current = true
    onResumeRequested()
    if (m.trashedAt == null && !m.stopSavePending && (m.state === 'stopped' || m.state === 'done')) void resumeRecording()
  }, [onResumeRequested, m, notes, starting])
  useEffect(() => {
    if (!resumeQueued || resuming.current || !m || m.state === 'recording') return
    if (m.stopSavePending || m.trashedAt != null || !resumesNote(m)) {
      setResumeQueued(false); setStarting(false); setResumeFailed(true); return
    }
    resuming.current = true
    void window.yogurt.meetings.resume(id).then(result => {
      if (!mounted.current) return
      if ('error' in result) setResumeFailed(true)
      else { requestFinish(false); setEditedHere(false) }
    }).catch(() => { if (mounted.current) setResumeFailed(true) }).finally(() => {
      resuming.current = false
      if (mounted.current) { setResumeQueued(false); setStarting(false) }
    })
  }, [id, resumeQueued, m])

  const [hasAudio,setHasAudio]=useState(false)
  useEffect(()=>{let active=true;const load=()=>void window.yogurt.audio.tracks(id).then(tracks=>{if(active)setHasAudio(!!tracks.length)});load();const off=window.yogurt.meetings.onChange(load);return()=>{active=false;off()}},[id])
  const openedTranscription=useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    if (m?.id !== id) return
    const stage = waitingForTranscript ? id + '/' + m.state : id
    if (openedTranscription.current === stage) return
    openedTranscription.current = stage
    if (waitingForTranscript || transcriptionBusy(m.transcriptionState)) setPrimary('transcript')
  }, [m, id, waitingForTranscript])
  const resumeUntil = Math.max(m?.eventEndedAt ?? 0, m?.endedAt == null ? 0 : m.endedAt + 10 * 60_000)
  const recent = useBoundaryTime(resumeUntil) < resumeUntil
  const stoppedHere = session?.stopped?.id === id
  const finished = !!m && (m.state === 'stopped' || m.state === 'done' || stoppedHere) && m.trashedAt == null
  const resumable = finished && m?.source !== 'audio-file'
  const headerResume = resumable && !session?.recording && (recent || stoppedHere && (m?.state === 'recording' || m?.stopSavePending))
  const resumeBusy = starting || !!m?.stopSavePending
  const recording = m?.state === 'recording'
  const processing: TranscriptionState | 'summarizing' | null = m?.trashedAt == null && (!recording || stoppedHere) && (transcribing || finishingTranscript || finishing || stoppedHere && (recording || m?.stopSavePending) || step)
    ? transcribing ? m!.transcriptionState! : !finishingTranscript && !finishing && !recording && step ? 'summarizing' : 'transcribing' : null
  const status = usePopoverPresence(processing, !reducedMotion, motion.surface)
  const displayedProcessing = modelWaiting ? null : status.value
  // Keep the same wording and marker during the Stop control's exit.
  const lastSummary = useRef<{ label: string; description?: string; hold?: string }>(undefined)
  if (step) lastSummary.current = { label: step.label, description: summaryLabel, hold }
  const displayedSummary = displayedProcessing === 'summarizing' ? lastSummary.current : undefined
  const transcriptWorking = !!displayedProcessing && displayedProcessing !== 'summarizing'
  // Start the exit with the job's completion, before the toolbar finishes fading.
  const workingTab = !processing || modelWaiting || hold ? null : processing === 'summarizing' ? 'summary' : 'transcript'
  // ResizeObserver already follows the animated button. Don't ease its underline a second time.
  useLayoutEffect(() => { setTabPointer(false) }, [workingTab, hasEnhanced])
  const statusShown = useRef<boolean>(undefined), statusArrived = useRef(false)
  if (m && notes) {
    if (statusShown.current === false && processing) statusArrived.current = true
    statusShown.current = !!processing
  }
  const readFailed = meetingReadFailed || notesReadFailed
  if (!m || !notes) return readFailed ? <><StartRecording newNote /><ReadError testId="note-read-error" retry={retryRead} /></> : <LoadingContent pending skeleton={<Loading layout="note" />} className="loading-note-frame" />
  /** in the Trash: it can be read and restored, not recorded into */
  const trashed = m.trashedAt != null
  const shown = hasEnhanced ? view : 'mine'

  const pick = (v: 'mine' | 'enhanced') => { picked.current = true; setView(v); mineSave.flush(); enhancedSave.flush() }
  const revealEditor = (side: 'mine' | 'enhanced') => {
    rememberScrollPositions()
    flushSync(() => { requestFinish(false); picked.current = true; setPrimary('notes'); setView(side); setTabPointer(false) })
  }
  const pickPrimary = (next: 'transcript' | 'notes', pointer = false) => {
    setTabPointer(pointer)
    if (next === primaryState) return
    setPrimary(next)
    if (next === 'transcript') setRewriteOpen(false)
    void mineSave.flush(); void enhancedSave.flush()
  }
  const pickTab = (next: 'transcript' | 'notes', side?: 'mine' | 'enhanced', pointer = false) => {
    requestFinish(false)
    rememberScrollPositions()
    pickPrimary(next, pointer)
    if (side) pick(side)
  }

  const primaryKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
    e.preventDefault()
    const buttons = [...(hasEnhanced ? [summaryButton.current] : []), notesButton.current, transcriptButton.current]
    const direction = getComputedStyle(e.currentTarget).direction === 'rtl' ? -1 : 1
    const step = e.key === 'ArrowRight' ? direction : -direction
    const index = buttons.indexOf(e.currentTarget)
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1 : (index + step + buttons.length) % buttons.length
    buttons[next]?.click()
    buttons[next]?.focus({ preventScroll: true })
  }
  const saveAll = async () => (await Promise.all([mineSave.flush(), enhancedSave.flush()])).every(Boolean)
  const startPrepared = async () => {
    if (starting) return
    setStarting(true); setStartFailed(false)
    try {
      if (!await saveAll()) return
      const result = await window.yogurt.meetings.startPrepared(id)
      setStartFailed('error' in result)
      if (!('error' in result)) { setPrimary('notes'); setView('mine') }
    } catch { setStartFailed(true) }
    finally { setStarting(false) }
  }
  const resumeRecording = async (confirmed = false) => {
    if (resumeBusy) return
    if ((notes.edited || editedHere) && !confirmed) { setResumeConfirm(true); return }
    setResumeConfirm(false); setStarting(true); setResumeFailed(false)
    try {
      if (!await saveAll()) { setStarting(false); return }
      if (mounted.current) setResumeQueued(true)
    } catch { setResumeFailed(true); setStarting(false) }
  }
  const saveStatus = mineSave.status === 'failed' || enhancedSave.status === 'failed' ? 'failed'
    : mineSave.status === 'saving' || enhancedSave.status === 'saving' ? 'saving' : 'saved'
  const writeAgain = async (note?: string) => {
    if (!await saveAll()) return
    setEditedHere(false)
    void window.yogurt.notes.writeAgain(id, note)
  }
  const hasSummary = !!notes.enhanced?.trim()
  const runTranscript=async(again=false,spoken?:Spoken,model?:string)=>{
    if(!await saveAll())return false
    try {
      const started=await window.yogurt.transcript.run(id,again,spoken,model)
      if(started)setPrimary('transcript')
      else if(spoken!==undefined||model!==undefined)toasts.add({ type: 'error',title:t("Yogurt couldn't transcribe this file.")})
      return started
    } catch {toasts.add({ type: 'error',title:t("Yogurt couldn't transcribe this file.")});return false}
  }
  const transcriptReason = recording || m.stopSavePending ? t('Available after recording')
    : summaryLabel ?? (finishing ? t('Transcribing…') : !hasAudio ? t('Audio is unavailable.') : undefined)
  const generation = summaryAction({ hasSummary, hasContent, recording, busy: summarizing, downloading: !!(setup?.notesDownloading || setup?.notesError), trashed })
  if (generation && summaryLabel) generation.reason = summaryLabel
  const requestRewrite = () => {
    if (!generation || generation.reason) return
    if (hasSummary) setRewriteOpen(true)
    else void writeAgain()
  }

  return (
    <LoadingContent onReady={() => {
      // A keyboard request can open Ask while the loading frame still hides the note.
      setChatAnchor(readingArea.current)
      document.dispatchEvent(new CustomEvent('audio-upload-note-ready', { detail: id }))
    }} pending={false} skeleton={<Loading layout="note" />} className="loading-note-frame"><div data-testid="note" className="document-main relative flex h-full bg-bg">
      {resumeConfirm && <Modal testId="resume-confirm" role="alertdialog" title={t('Record more in this note?')}
        description={t('Your notes, transcript, and previous audio are kept. Your edited summary will be replaced when you stop recording.')}
        onCancel={() => setResumeConfirm(false)}>
        <div className="modal-actions">
          <button data-testid="resume-yes" onClick={() => void resumeRecording(true)} className="modal-button primary">{t('Resume recording')}</button>
          <ModalClose data-dialog-cancel data-testid="resume-cancel" className="workspace-button">{t('Cancel')}</ModalClose>
        </div>
      </Modal>}
      {pageActions && createPortal(<div data-testid="note-topbar" className="note-header-actions">
        {/* NotesSetup already reports model downloads and failures in the shared title bar. */}
        {displayedProcessing && <TranscriptionControl
          state={displayedProcessing === 'summarizing' ? undefined : displayedProcessing}
          summary={displayedSummary?.label} waiting={displayedSummary?.hold ?? hold}
          arriving={statusArrived.current && !reducedMotion} leaving={!processing}
          onStop={() => void (transcribing ? window.yogurt.transcript.stop(id) : window.yogurt.notes.stop(id)).catch(() => toasts.add({ type: 'error', title: t("Yogurt couldn't make that change. Try again.") }))} />}
        <ShareMenu id={id} shown={shown} status={notes.status} summaryLabel={summaryLabel} hasEnhanced={hasSummary} hasNotes={!!notes.mine.trim()} hasTranscript={hasTranscript} trashed={trashed} beforeUse={saveAll} />
          <NoteMenu key={id} recordingActions={recording && !stoppedHere && !session?.recording ? { paused: !!m.paused, busy: pausing, pause: () => { void togglePause() }, stop: stopRecording } : undefined}
            transcription={{reason:transcriptReason,run:()=>void runTranscript(true)}} generation={generation} hasSummary={hasSummary} edited={notes.edited || editedHere} rewriteOpen={rewriteOpen} setRewriteOpen={setRewriteOpen}
            onWriteAgain={(note) => { if (!generation || generation.reason) return; pickPrimary('notes'); pick('enhanced'); void writeAgain(note) }} recording={recording} savePending={m.stopSavePending} trashed={trashed} onRename={() => setRenaming(true)} onDelete={() => { void saveAll().then((saved) => { if (!saved) return; if (trashed) setDeleting(true); else void moveToTrash(id, `/note/${id}`) }) }}
            folders={(close) => <FolderPicker testId="note-menu-folders" meetingId={id} onNew={() => { close(); setNamingFolder(true) }} />} />
      </div>, pageActions)}
      {headerResume ? <StartRecording testId="note-resume" primaryBusy={resumeBusy} primaryLabel={t('Resume recording')}
        primaryTitle={t('Resume recording in this note')} onPrimary={() => { void resumeRecording() }} />
        : m.state === 'prepared' && !trashed ? <PreparedRecording state={preCall} starting={starting} onStart={() => { void startPrepared() }}
        onCancel={() => { void window.yogurt.preCall.cancel(id).then(() => toasts.add({ type: 'info', title: t('Recording won’t start automatically.'), data: { testId: 'pre-call-cancelled' } })).catch(() => toasts.add({ type: 'error', title: t("Yogurt couldn't make that change. Try again.") })) }} />
        : <StartRecording newNote primaryBusy={starting} onResume={resumable && !m.stopSavePending ? () => void resumeRecording() : undefined} />}
      <div data-testid="note-state" data-state={m.state} data-paused={!!m.paused} className="note-layout relative flex min-w-0 flex-1 flex-col" data-tab-pointer={tabPointer}>
        <div ref={readingArea} className="note-reading-area">
        <header className="note-header note-page-width">
          <Title meeting={m} editing={renaming} onEdit={setRenaming} pageUndo={pageUndo} />
        </header>
        <div className="note-details note-page-width">
          <dl className="note-properties" data-testid="note-metadata">
            <div><dt>{t('Meeting')}</dt><dd><NoteDate m={m} /></dd></div>
            <div><dt>{t('People')}</dt><dd><People m={m} /></dd></div>
            <div><dt>{t('Folder')}</dt><dd><FolderChip meetingId={id} onNew={() => setNamingFolder(true)} suggestion={folderSuggestion} /></dd></div>
          </dl>
            {trashed && (
              <div data-testid="note-trashed" role="status" className="mt-5 flex flex-wrap items-center gap-3 rounded-xl border border-line bg-card px-4 py-3 text-[13px] leading-relaxed">
                <Trash2 size={16} aria-hidden="true" className="shrink-0 text-muted" />
                <p className="min-w-48 flex-1">{t('This note is in the Trash.')}</p>
                <button data-testid="note-restore" onClick={() => void window.yogurt.meetings.restore(id)} className="workspace-button"><RotateCcw size={13} aria-hidden="true" />{t('Restore')}</button>
              </div>
            )}

        </div>
        <div className="note-tabs-header note-page-width">
          <div ref={primaryTabs} className="note-primary-tabs" data-summary-arriving={finishRequested && hasEnhanced && !reducedMotion}>
            <div role="tablist" aria-label={t('Meeting view')} className="contents">
            {hasEnhanced && <button ref={summaryButton} id="note-summary-tab" data-working={workingTab === 'summary' || undefined} data-testid="note-summary-tab" role="tab" aria-selected={primary === 'notes' && shown === 'enhanced'} aria-controls="note-notes-panel"
              aria-describedby={displayedProcessing || modelWaiting ? 'note-summary-phase' : undefined}
              tabIndex={primary === 'notes' && shown === 'enhanced' ? 0 : -1} onKeyDown={primaryKey}
              onClick={(e) => pickTab('notes', 'enhanced', e.detail > 0)}>
              <TabLabel>{t('Summary')}</TabLabel><TabLoader />
            </button>}
            <button ref={notesButton} id="note-notes-tab" data-testid="note-notes-tab" role="tab" aria-selected={primary === 'notes' && shown === 'mine'} aria-controls="note-notes-panel"
              data-version={shown} tabIndex={primary === 'notes' && shown === 'mine' ? 0 : -1} onKeyDown={primaryKey}
              onClick={(e) => pickTab('notes', 'mine', e.detail > 0)}>
              <TabLabel>{t('My notes')}</TabLabel>
            </button>
            <button ref={transcriptButton} id="note-transcript-tab" data-working={workingTab === 'transcript' || undefined} data-testid="note-transcript-toggle" role="tab" aria-selected={primary === 'transcript'} aria-controls="note-transcript-panel"
              aria-describedby={transcriptWorking ? 'note-transcript-phase' : undefined}
              tabIndex={primary === 'transcript' ? 0 : -1} onKeyDown={primaryKey} onClick={(e) => pickTab('transcript', undefined, e.detail > 0)}>
              <TabLabel>{t('Transcript')}</TabLabel><TabLoader />
            </button>
            </div>
            {transcriptWorking && <span id="note-transcript-phase" hidden>{hold ?? t('Transcribing…')}</span>}
            {hasEnhanced && (displayedProcessing || modelWaiting) && <span id="note-summary-phase" hidden>{displayedSummary?.description ?? summaryLabel ?? t('Transcribing…')}</span>}
            {primary === 'transcript' && <div className="note-primary-tools">{!trashed && <SpokenMenu id={id} recording={recording} transcribe={spoken => runTranscript(true,spoken)} />}{!trashed && !recording && hasAudio && hasTranscript && <SpeechModelMenu key={id} id={id} current={m.transcribedWith} disabled={!!transcriptReason || transcribing} transcribe={model => runTranscript(true,undefined,model)} />}<div ref={setTranscriptToolbar} className="note-transcript-tools" /></div>}
            <span data-testid="note-tab-indicator" className="note-tab-indicator" aria-hidden="true" />
          </div>
        </div>
        <div ref={readingScroll} className="note-page-scroll" data-testid="note-page-scroll">
        {readFailed && <InlineError testId="note-read-error" retry={retryRead} />}
          <div className="note-panels">
          <NoteReadingPane active={primary === 'notes'} summary={shown === 'enhanced'} generating={shown === 'enhanced' && (summaryState === 'waiting' || summaryState === 'streaming')} writing={shown === 'enhanced' && summaryState === 'streaming'} scroll={readingScroll} floating={floating}>
                {/* Keep each editor's native history when switching reading tabs. */}
                <div className="contents" hidden={shown !== 'mine'}><Editor
                  pageUndo={{ history: pageUndo, field: 'mine', reveal: () => revealEditor('mine') }}
                  focus={primary === 'notes' && shown === 'mine' && at?.ms === null ? at : undefined} testId="note-mine" label={t('My notes')} className="min-h-[40vh]" markdown={notes.mine} placeholder={t('Add notes to guide the summary')}
                  onChange={(md) => { typing.current = true; const next = { ...current.current!, mine: md }; current.current = next; setNotes(next); mineSave.change(md) }}
                  onBlur={() => { typing.current = false; mineSave.flush() }}
                /></div>
                <div className="contents" hidden={shown !== 'enhanced'}>
                  {manualSummary ? <ManualSummary disabled={!generation || !!generation.reason} onGenerate={requestRewrite} />
                    : <Enhanced key={id} step={step} pageUndo={{ history: pageUndo, field: 'enhanced', reveal: () => revealEditor('enhanced') }} presentation={summaryState} activity={activity} setup={setup} focus={primary === 'notes' && shown === 'enhanced' && at?.ms === null ? at : undefined} notes={notes} disabled={starting} onChange={(md) => { setEditedHere(true); const next = { ...current.current!, enhanced: md }; current.current = next; setNotes(next); enhancedSave.change(md) }} onBlur={enhancedSave.flush} onRetry={requestRewrite} />}
                </div>
          </NoteReadingPane>
          {(primary === 'transcript' || transcriptVisited) && <section hidden={primary !== 'transcript'} id="note-transcript-panel" role="tabpanel" aria-labelledby="note-transcript-tab" className="note-content note-transcript-pane">
            <Transcript notice={noteTranscriptNotice(m, { recording, hasAudio, hasTranscript, run: () => void runTranscript(), upload: () => void openAudioUpload() })} id={id} processing={transcribing || finishingTranscript} replacing={!!m.transcriptionAgain} recording={recording} active={primary === 'transcript'} inline scroll={readingScroll} floating={floating} toolbar={transcriptToolbar} focus={at?.ms != null ? { ...at, ms: at.ms } : undefined} />
          </section>}
          </div>
        </div>
        </div>
        <footer ref={setFloating} className="note-footer">
            {m.stopSavePending && (
              <InlineError testId="note-stop-unsaved" className="mt-5">
                <span>{t("Recording stopped. Yogurt couldn't save when it ended. Keep Yogurt open.")}</span>
                <button data-testid="note-stop-retry" disabled={retryingStop} className="workspace-button" onClick={() => {
                  setRetryingStop(true)
                  void window.yogurt.meetings.retryStopSave(id).then((saved) => {
                    if (saved) transcriptButton.current?.focus({ preventScroll: true })
                  }).catch(() => {}).finally(() => setRetryingStop(false))
                }}>{retryingStop ? t('Saving…') : t('Try again')}</button>
              </InlineError>
            )}
          {primary === 'notes' && shown === 'enhanced' && notes.status === 'done' && notes.peopleChanged && !rewriteOpen && (
            <div data-testid="note-people-changed" className="note-notice pointer-events-auto flex items-center gap-3 border border-line ps-4 pe-2.5 text-[13px] shadow-[var(--shadow)]">
              <div className="flex min-w-0 flex-wrap items-center gap-3">
                <span>{t('The attendee list has changed.')}</span>
                <button data-testid="note-people-write-again" onClick={requestRewrite} className="workspace-button primary">{t('Regenerate summary')}</button>
              </div>
              <ActionTooltip><button type="button" className="ghost-btn workspace-icon shrink-0" aria-label={t('Close')} onClick={() => {
                void window.yogurt.notes.dismissPeopleChange(id, attendeeMembership(m.attendees)).catch(() => {
                  toasts.add({ type: 'error', title: t("Yogurt couldn't make that change. Try again.") })
                })
              }}><X size={14} aria-hidden="true" /></button></ActionTooltip>
            </div>
          )}
          {saveStatus === 'failed' && (
            <InlineError testId="note-save-status" className="pointer-events-auto mx-auto mt-3 w-fit max-w-[calc(100%-32px)]">
              <span data-testid="note-save-warning">{mineSave.reason === 'too-long' || enhancedSave.reason === 'too-long' ? t('This note is too long to save. Shorten it.') : t("Couldn't save your changes")}</span>
              <button data-testid="note-save-retry" className="workspace-button" onClick={() => { void saveAll() }}>{t('Try again')}</button>
            </InlineError>
          )}
          {saveStatus !== 'failed' && <p data-testid="note-save-status" data-state={saveStatus} role="status" className="sr-only">
            {saveStatus === 'saving' ? t('Saving…') : osWords({ mac: t('Saved on this Mac'), other: t('Saved on this computer') })}
          </p>}
          {startFailed && <p role="alert" className="pointer-events-auto mx-auto mt-3 w-fit text-[13px] text-danger">{t("Yogurt couldn't start the notes.")}</p>}
          {resumeFailed && <p data-testid="note-resume-failed" role="alert" className="pointer-events-auto mx-auto mt-3 w-fit max-w-[calc(100%-32px)] text-[13px] text-danger">{t("Couldn't resume recording. Your existing note and audio are kept.")}</p>}
          {pauseFailed && recording && <p role="alert" className="pointer-events-auto mx-auto mt-3 w-fit text-[13px] text-danger">{pauseFailed === 'pause' ? t("Couldn't pause the recording.") : t("Couldn't resume the recording.")}</p>}
          {recording && recorder?.meetingId === id && <MicFeedback state={recorder.micState} paused={!!m.paused} />}
          {!recording && recorder?.meetingId === id && recorder.micState === 'unconfirmed' && <MicFeedback state="unconfirmed" />}
          {recording && hint && <RecordingHint hint={hint} />}
          {createPortal(<div className="note-floating-ask"><Ask id={id} recording={recording} anchor={chatAnchor} onSource={onSource} /></div>, document.body)}
        </footer>
      </div>
      {deleting && <DeleteNote id={id} title={m.title} onDone={() => setDeleting(false)} />}
      {namingFolder && <FolderName onDone={(made) => { setNamingFolder(false); if (made) void window.yogurt.folders.add(made.id, id) }} />}
    </div></LoadingContent>
  )
}

/** The note's title: click it to rename; Return or clicking away saves, Escape keeps the old one */
export function Title({ meeting, editing, onEdit, pageUndo }: { meeting: Pick<MeetingView, 'id' | 'title'>; editing: boolean; onEdit: (on: boolean) => void; pageUndo: PageUndo }) {
  const { id, title } = meeting
  const [draft, setDraft] = useState(title)
  const input = useRef<HTMLInputElement>(null), last = useRef(title), saved = useRef(title), group = useRef(0)
  const acknowledged = useRef(title), writes = useRef(new Set<string>()), request = useRef(0)
  const cancelled = useRef(false)
  useLayoutEffect(() => {
    acknowledged.current = title
    // An older rename acknowledgement must not replace a newer undo or unsaved typing.
    if (title === saved.current) { writes.current.clear(); return }
    if (writes.current.delete(title)) return
    writes.current.clear(); pageUndo.invalidate('title'); saved.current = title; last.current = title; setDraft(title)
  }, [meeting, pageUndo])
  useLayoutEffect(() => { if (editing) { cancelled.current = false; input.current?.focus(); input.current?.select() } }, [editing])
  const save = (value: string) => {
    const title = value.replace(/\s+/g, ' ').trim().slice(0, 200)
    if (!title || title === saved.current) return
    saved.current = title
    writes.current.add(saved.current)
    const revision = ++request.current
    void window.yogurt.meetings.rename(id, value).catch(() => {
      if (request.current !== revision) return
      writes.current.clear(); saved.current = acknowledged.current
      toasts.add({ type: 'error', title: t("Yogurt couldn't make that change. Try again.") })
    })
  }
  useEffect(() => pageUndo.register('title', {
    read: () => input.current?.value ?? '',
    focus: () => flushSync(() => onEdit(true)),
    run: direction => {
      const changed = document.execCommand(direction)
      if (changed && input.current) { save(input.current.value); input.current.select(); input.current.scrollIntoView({ block: 'nearest' }) }
      return changed
    },
  }), [id, pageUndo, onEdit])
  const cls = 'note-title-type w-full font-sans'
  const done = () => {
    onEdit(false); group.current++
    if (!cancelled.current && draft.trim()) save(draft)
    else { pageUndo.invalidate('title'); last.current = saved.current; setDraft(saved.current) }
  }
  // Hiding the input preserves its native undo history after the title is saved.
  return (
    <><h1 hidden={editing} data-testid="note-title" className={cls}>
      <button onClick={() => onEdit(true)} title={title} aria-description={t('Rename')} className="note-title-btn -mx-1 rounded-lg px-1 text-start">{title}</button>
    </h1>
    <input ref={input} hidden={!editing} data-testid="note-title-input" aria-label={t('Title')} value={draft} maxLength={200}
      onFocus={(e) => e.currentTarget.select()} onChange={(e) => {
        const value = e.target.value, type = (e.nativeEvent as InputEvent).inputType
        pageUndo.change('title', last.current, value, group.current, type === 'historyUndo' ? 'undo' : type === 'historyRedo' ? 'redo' : undefined)
        last.current = value; setDraft(value)
      }} onBlur={done}
      onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); else if (e.key === 'Escape') { cancelled.current = true; e.currentTarget.blur() } }}
      className={`${cls} -mx-1 rounded-lg bg-transparent px-1 outline-none ring-1 ring-line focus-visible:ring-accent`} /></>
  )
}

export function ManualSummary({ disabled, onGenerate }: { disabled: boolean; onGenerate: () => void }) {
  return <div className="note-empty empty-state" data-testid="summary-manual">
    <div className="empty-state-content">
      <div className="empty-tile"><FileText size={28} aria-hidden="true" /></div>
      <div className="transcript-empty-notice">
        <p>{t('You can generate a summary when you are ready.')}</p>
        <button type="button" className="workspace-button primary" disabled={disabled} onClick={onGenerate}>{t('Generate summary')}</button>
      </div>
    </div>
  </div>
}

export function Enhanced({ notes, presentation, setup, activity = summaryActivity(notes, setup), step: progress, disabled, onChange, onBlur, onRetry, focus, pageUndo }: {
  pageUndo: EditorPageUndo; step?: SummaryStep; presentation: ReturnType<typeof summaryPresentation>
  activity?: ReturnType<typeof summaryActivity>; setup?: SetupState; focus?: { match?: string; seq: number }
  notes: NoteView; disabled?: boolean; onChange: (md: string) => void; onBlur: () => void; onRetry: () => void
}) {
  const { status } = notes
  const writing = presentation === 'streaming'
  const surface = useRef<HTMLDivElement>(null)
  const previous = useRef(presentation)
  useLayoutEffect(() => {
    const pane = surface.current?.closest<HTMLElement>('.note-page-scroll')
    if ((status === 'failed' || status === 'stopped') && previous.current === 'streaming' && pane && !surface.current?.closest('[hidden]')) pane.scrollTop = 0
    previous.current = presentation
  }, [presentation, status])
  const draft = useSmoothText(writing ? notes.draft : '', writing, { minCommitMs: 32 })
  const started = useRef(false)
  // The retained smoother can still be empty or a bare Markdown marker when the first chunk arrives.
  if (!writing) started.current = false
  else if (!started.current) started.current = hasText(mdToDoc(draft, { streaming: true, tables: true }))
  if (presentation === 'hidden') return null
  if (presentation === 'failed') {
    return (
      <InlineError testId="note-enhanced-failed">
        <span>{t("Yogurt couldn't generate this summary.")}{notes.error && <> {notes.error}</>}</span>
        <button onClick={onRetry} className="workspace-button">{t('Try again')}</button>
      </InlineError>
    )
  }
  if (presentation === 'empty') return <p data-testid="note-enhanced-empty" className="text-[15px] text-muted">{t('There is no transcript or typed note to summarize.')}</p>
  if (activity === 'model-error' || activity === 'model-download') return <NotesModelWait setup={setup ?? null} label={summaryActivityLabel(activity)} downloading={percent => (
    <p data-testid="note-enhanced-model-download" className="text-[15px] text-muted"><span role="status">{summaryActivityLabel(activity)}</span>{percent && <span className="whitespace-nowrap"> · {percent}</span>}</p>
  )}><p role="status" className="text-[15px] text-muted">{summaryActivityLabel(activity)}</p></NotesModelWait>
  const step = presentation === 'waiting' || writing ? progress ?? summaryStep(notes) : undefined
  const announcement = step?.phase === 'parts' ? `${step.label} ${step.count}` : step?.label
  return <>
    <span className="sr-only" aria-live="polite" aria-atomic="true">{announcement}</span>
    {step && !started.current ? <SummaryWaiting step={step} /> :
      <div ref={surface} data-testid="note-enhanced" data-status={status} className={writing ? 'streaming' : ''}>
        {status === 'failed' && <InlineError testId="note-enhanced-rewrite-failed" className="mb-6">
          <span>{t("Yogurt couldn't regenerate the summary, so your previous version is still shown.")}{notes.error && <> {notes.error}</>}</span>
          <button onClick={onRetry} className="workspace-button">{t('Try again')}</button>
        </InlineError>}
        <Editor pageUndo={pageUndo} focus={focus} testId="note-enhanced-editor" label={t('Summary')} className="enhanced" markdown={writing ? draft : notes.enhanced ?? ''} streaming={writing} editable={!writing && !disabled} onChange={onChange} onBlur={onBlur} />
        {notes.fallback && !writing && <p data-testid="note-enhanced-fallback" className="mt-6 text-[12px] text-muted">{notes.fallback}</p>}
      </div>}
  </>
}
