import { attendeeMembership as stamp, sameAttendeeMembership } from '../../shared/people'
import type { Meeting, Store } from '../store'
import type { NotesModelOptions, NotesModel } from './model'
import type { NoteSaveResult, NoteSide, NoteStatus, NoteView } from '../../shared/types'
import { cleanTitle, enhance, languageName, titlePrompt, type Llm, type PartSummary } from './enhance'
import { meetingWords } from '../vocab'
import type { Queue } from './queue'
import { createMeetingGists, type GistStore } from './gist'
import { NotesAiError } from '../notesAi/error'

/** The notes wait for the transcript and the names from the call, but never longer than this for the names */
export const NAMES_WAIT_MS = 60_000
/** people changed after the notes were written: they are written again once no more changes came for this long */
export const PEOPLE_REWRITE_MS = 3000
/** Reject oversized notes without silently discarding any accepted editor text. */
export const NOTES_MAX = 2_000_000
/** the draft goes to the window at most this often while it is written */
const DRAFT_EVERY_MS = 50

/**
 * Enhanced notes for each meeting: written after it stops (once its transcript and the names from the call are in), through
 * the one model queue, streamed to the window as they are written, then saved. "Write again" goes the same way.
 */
export function hookNotes(p: {
  store: GistStore & Pick<Store, 'setNotes' | 'writtenWith' | 'setWrittenWith' | 'attendeeNoticeDismissed' | 'setDismissedAttendees' | 'segments' | 'updateMeeting' | 'unenhancedMeetings'>
  queue: Queue
  model: Pick<NotesModel, 'llm'> & Partial<Pick<NotesModel, 'needsLoad'>>
  /** the recording's files and transcript are final */
  transcribed: (id: string) => Promise<void>
  /** the names from the call are on its lines (callNames) */
  named?: (id: string) => Promise<void>
  /**
   * the other voices are told apart and named (voices/), once the meeting is finished: after the call's names. It
   * resolves by itself when that takes too long (voices.forSummary); failing, the notes are written all the same
   */
  voiced?: (id: string) => Promise<void>
  /** A slow voices pass can still be waiting behind the summary. */
  voicesPending?: (id: string) => boolean
  /**
   * Stop, pressed while the meeting is still finished off after its recording (its last words, the names, the voices:
   * the note says Transcribing): stops all of that and leaves the meeting's transcription stopped, for the person to
   * continue (finishingPass.ts). Resolves when nothing of it runs any more
   */
  stopFinishing?: (id: string, transcriptOnly: boolean) => Promise<void>
  /** the language most of the meeting was in, when the transcription knows it */
  language: (id: string) => string | null
  /** read when writing, so regenerations use the current default */
  summaryLanguage?: () => string
  /** Settings → Summary instructions ('' for none) */
  summaryInstructions?: () => string
  onStop: (fn: (m: Meeting) => void) => unknown
  /** a meeting's notes changed: status, draft or saved text */
  send: (v: NoteView) => void
  /** the meeting's own row changed (title, summary status or completion) */
  changed: (id: string) => void
  /** what the meeting's row shows of a wait changed, and nothing of the meeting itself: a dictation began or stopped holding its work */
  heldChanged?: (id: string) => void
  summarized?: (id: string) => void
  namesWaitMs?: number
  /** a long meeting's parts summarised while it was recorded (readAhead.ts) */
  earlier?: (id: string) => PartSummary[]
  peopleRewriteMs?: number
  /** the person's own name, so the invite's other person is known */
  me?: () => string
}) {
  const listeners = new Set<(view: NoteView) => void>()
  const send = (view: NoteView) => { p.send(view); for (const listener of listeners) listener(view) }
  const stopped = new Set<string>()
  const stopping = new Map<string, Promise<void>>()
  const resuming = new Map<string, object>()
  const gists = createMeetingGists({ ...p, resuming: id => resuming.has(id) })
  const live = new Map<string, Pick<NoteView, 'status' | 'draft' | 'reading' | 'step'> & { transcriptOnly?: boolean; error?: string }>()
  /** a rewrite for new people, waiting for the changes to settle */
  const rewriteTimers = new Map<string, NodeJS.Timeout>()
  const rewriting = new Set<string>()
  /** notes the local backup wrote because the chosen AI couldn't be reached: the quiet line saying so */
  const wroteLocally = new Map<string, string>()
  /** who the notes had before a rewrite swapped new ones in: put back if the open note kept its own edits instead */
  const writingPeople = new Map<string, { stamp: string }>()
  const stampBefore = new Map<string, string | null>()
  /** Latest editor revisions. Failed text survives route changes and renderer recreation, until saved or explicitly discarded. */
  const edits = new Map<string, Partial<Record<NoteSide, NoteSaveResult & { text?: string }>>>()
  const currentNotes = (id: string) => {
    const saved = p.store.notes(id), pending = edits.get(id)
    return { ...saved, mine: pending?.mine?.text ?? saved.mine, enhanced: pending?.enhanced?.text ?? saved.enhanced,
      edited: pending?.enhanced?.text !== undefined || saved.edited }
  }

  /** the notes were written with other people than the meeting has now (not known for notes older than this) */
  const changedMembership = (id: string) => {
    const was = p.store.writtenWith(id)
    if (was == null) return null
    const current = stamp(p.store.meeting(id)?.attendees ?? [])
    return sameAttendeeMembership(was, current) ? null : current
  }

  /**
   * A waiting note whose next job is held by a dictation: the summary once it is queued, before that (after Stop) the
   * pass that tells the speakers apart. Nothing while the notes model loads: that job is running.
   */
  const held = (id: string): NoteView['held'] => {
    const l = live.get(id)
    if (l?.status !== 'waiting' || l.step === 'loading') return undefined
    return p.queue.heldByDictation(id, l.step === 'transcribing' ? 'voices' : 'enhance') ? 'dictation' : undefined
  }
  p.queue.onHeld((id) => { if (live.get(id)?.status === 'waiting') { send(view(id)); p.heldChanged?.(id) } })

  /** out of date, unless they are being written again on their own right now (then no hint) */
  const view = (id: string): NoteView => {
    const n = currentNotes(id)
    const l = live.get(id)
    const waits = held(id)
    const saved = edits.get(id)
    const saves = saved && Object.fromEntries(Object.entries(saved).map(([side, edit]) => [side, { revision: edit.revision, status: edit.status, ...(edit.reason ? { reason: edit.reason } : {}) }]))
    const membership = n.enhanced != null && !rewriteTimers.has(id) && !rewriting.has(id) ? changedMembership(id) : null
    return { meetingId: id, mine: n.mine, enhanced: n.enhanced, edited: n.edited, status: l?.status ?? (n.enhanced != null ? 'done' : 'idle'), draft: l?.draft ?? '', peopleChanged: membership != null && !p.store.attendeeNoticeDismissed(id, membership), ...(l?.reading ? { reading: l.reading } : {}), ...(l?.step ? { step: l.step } : {}), ...(l?.error ? { error: l.error } : {}), ...(wroteLocally.has(id) ? { fallback: wroteLocally.get(id) } : {}), ...(waits ? { held: waits } : {}), ...(saves ? { saves } : {}) }
  }
  const rowStatus = (id: string) => {
    const note = live.get(id)
    return note?.status === 'waiting' && note.step === 'transcribing' ? 'transcribing' : note?.status
  }
  const set = (id: string, status: NoteStatus, draft = '', reading?: NoteView['reading'], step?: NoteView['step'], more: { transcriptOnly?: boolean; error?: string } = {}) => {
    const previous = rowStatus(id)
    live.set(id, { status, draft, reading, step, transcriptOnly: !!more.transcriptOnly, error: more.error }); send(view(id))
    if (previous !== rowStatus(id)) p.changed(id)
  }

  const saveEdit = (id: string, side: NoteSide, md: string, revision?: number, extra?: Pick<NoteView, 'mineFrom'>): NoteSaveResult => {
    const sides = edits.get(id) ?? {}, previous = sides[side]
    const rev = revision ?? (previous?.revision ?? 0) + 1
    // A delayed request/acknowledgement cannot replace a newer edit.
    if (previous && rev < previous.revision) return { revision: rev, status: 'failed', retained: false }
    if (previous?.revision === rev && previous.status === 'saved') return { revision: rev, status: 'saved' }
    const edit: NoteSaveResult & { text?: string } = { revision: rev, status: 'failed', text: md }
    sides[side] = edit
    edits.set(id, sides)
    try {
      if (!p.store.meeting(id)) { delete sides[side]; if (!Object.keys(sides).length) edits.delete(id); return { revision: rev, status: 'failed', retained: false } }
      // A draft arriving during generation is retained rather than silently ignored.
      if (md.length > NOTES_MAX) edit.reason = 'too-long'
      else if (side !== 'enhanced' || live.get(id)?.status !== 'writing') {
        p.store.setNotes(id, side === 'mine' ? { mine: md } : { enhanced: md, edited: true })
        edit.status = 'saved'; delete edit.text
      }
    } catch (e) { console.error('note edit was not saved; kept for retry', id, side, e) }
    try { send({ ...view(id), ...(edit.status === 'saved' ? extra : {}) }) } catch (e) { console.error('could not refresh the note after saving', id, e) }
    return { revision: rev, status: edit.status, ...(edit.status === 'failed' ? { retained: true, ...(edit.reason ? { reason: edit.reason } : {}) } : {}) }
  }
  const retryDrafts = (onlyId?: string): boolean => {
    let saved = true
    for (const [id, sides] of edits) {
      if (onlyId && id !== onlyId) continue
      for (const side of ['mine', 'enhanced'] as const) {
        const edit = sides[side]
        if (edit?.text !== undefined && saveEdit(id, side, edit.text, edit.revision).status !== 'saved') saved = false
      }
    }
    return saved
  }

  /**
   * quiet: written again for new people, out of sight. The notes on screen stay as they are until the new ones are done,
   * then change all at once (never if the person edited them meanwhile).
   */
  const write = async (id: string, signal: AbortSignal, quiet = false, note?: string, options?: NotesModelOptions) => {
    const m = p.store.meeting(id)
    if (!m || m.state === 'recording' || resuming.has(id) || (quiet && live.has(id))) return
    const was = currentNotes(id)
    const mine = was.mine
    const current = note?.trim() && was.enhanced?.trim() ? was.enhanced : undefined
    const segments = p.store.segments(id)
    if (!current && !segments.length && !mine.trim()) { if (!quiet) finish(m, 'empty'); return }
    // the people the prompt is built with: a change while writing then still marks these notes as out of date
    const used = { stamp: stamp(m.attendees) }
    writingPeople.set(id, used)
    const language = m.language ?? p.language(id)
    let draft = '', last = 0, timer: NodeJS.Timeout | undefined
    // blank lines would show as empty paragraphs while streaming, then vanish once tidied: never shown
    const flush = () => { timer = undefined; last = Date.now(); if (!signal.aborted) set(id, 'writing', draft.replace(/\n[ \t]*(?=\n)/g, '')) }
    try {
      console.info('NOTES', `writing the notes of ${id}`)
      if (!quiet) set(id, 'waiting', '', undefined, p.model.needsLoad?.(options) ? 'loading' : undefined)
      const llm = await p.model.llm(signal, options)
      signal.throwIfAborted()
      // A queued note can be waiting for other work. Only now does the model start on its input.
      if (!quiet) set(id, current ? 'writing' : 'waiting', '', segments.some(s => s.text.trim()) ? 'transcript' : 'notes')
      // a generic title (or one made from earlier notes) gets one from these notes; theirs or the calendar's never
      const retitle = (x: Meeting) => x.titleSource === 'generic' || x.titleSource === 'auto'
      let askTitle: ((llm: Llm) => Promise<string>) | undefined
      const md = await enhance({ signal, meeting: m, mine, segments, language, note, current, summaryLanguage: p.summaryLanguage?.(), instructions: p.summaryInstructions?.() || undefined, me: p.me?.(), words: meetingWords(m, segments), ...(retitle(m) ? { titleLater: (ask) => { askTitle = ask } } : {}) }, llm, (t) => {
        if (quiet || signal.aborted) return
        draft += t
        if (timer) return
        const wait = DRAFT_EVERY_MS - (Date.now() - last)
        if (wait <= 0) flush(); else timer = setTimeout(flush, wait)
      }, quiet ? undefined : reading => { if (!signal.aborted) set(id, 'writing', '', reading) }, p.earlier?.(id))
      if (timer) clearTimeout(timer)
      const fallback = llm.fallback?.()
      const lineFor = () => { if (fallback) wroteLocally.set(id, fallback); else wroteLocally.delete(id) }
      if (quiet) {
        // stopped for a recording: the queue runs it again. Edited (or written again by hand) meanwhile: theirs stands
        const now = currentNotes(id)
        if (signal.aborted || live.has(id)) return
        if (now.edited || now.enhanced !== was.enhanced) { queueTitle(id); return }
        stampBefore.set(id, p.store.writtenWith(id))
        lineFor()
        p.store.setNotes(id, { enhanced: md, edited: false, summaryModel: llm.modelSpec?.() ?? options?.model?.spec ?? null, summarizedAt: Date.now() })
        void gists.schedule(id, true)
        p.store.setWrittenWith(id, used.stamp)
        send({ ...view(id), rewrittenFrom: was.enhanced ?? '' })
        queueTitle(id, askTitle, m.attendees)
        p.summarized?.(id)
        return
      }
      signal.throwIfAborted()
      if (current && (currentNotes(id).enhanced !== current || md.length > NOTES_MAX)) throw new Error('Could not save the revised summary')
      // the person's own notes stay as they typed them, even if they typed on while this was written
      lineFor()
      p.store.setNotes(id, { enhanced: md, edited: !!current && was.edited, summaryModel: llm.modelSpec?.() ?? options?.model?.spec ?? null, summarizedAt: Date.now() })
      void gists.schedule(id, true)
      p.store.setWrittenWith(id, used.stamp)
      finish(m, 'done')
      queueTitle(id, askTitle, m.attendees)
      p.summarized?.(id)
    } catch (e) {
      if (timer) clearTimeout(timer)
      if (quiet) { if (!signal.aborted) console.error('writing the notes again for new people failed', id, e); throw e }
      // If paused, the queue reports the reason when it puts this job back.
      if (signal.aborted) throw e
      console.error('writing the notes failed', id, e)
      // another AI for notes says why in plain words (not installed, not signed in, not running…)
      set(id, 'failed', '', undefined, undefined, { error: e instanceof NotesAiError ? e.message : undefined })
      throw e
    } finally { if (writingPeople.get(id) === used) writingPeople.delete(id) }
  }

  /**
   * A title from the notes just saved, for a meeting whose title is generic (or was made from earlier notes): a job of
   * its own, so one stopped for a recording asks again later and never writes the notes again.
   */
  const queueTitle = (id: string, ask?: (llm: Llm) => Promise<string>, people = p.store.meeting(id)?.attendees) => {
    const current = () => {
      const m = p.store.meeting(id)
      return m && !resuming.has(id) && m.state !== 'recording' && (m.titleSource === 'auto' || (ask && m.titleSource === 'generic'))
        && JSON.stringify(m.attendees) === JSON.stringify(people) ? m : undefined
    }
    void p.queue.enqueue(async (signal) => {
      if (!current()) return
      const llm = await p.model.llm(signal), m = current()
      if (!m || signal.aborted) return
      const me = p.me?.() ?? ''
      const n = currentNotes(id)
      // shortcut: title-only refreshes read the first 6000 characters; expand if long notes need later context.
      const context = (n.enhanced ?? n.mine).slice(0, 6000)
      const t = cleanTitle(await (ask ? ask(llm) : llm.chat(`${titlePrompt(p.summaryLanguage?.() ? '' : languageName(m.language ?? p.language(id)), me, m.attendees)}\n\nNotes:\n${context}`,
        () => {}, { maxTokens: 40, temperature: 0.3 })), me)
      // renamed or people changed while it was asked for: discard the obsolete answer.
      if (!t || signal.aborted || !current()) return
      p.store.updateMeeting(id, { title: t, titleSource: 'auto' })
      p.changed(id)
    }, 'enhance', id).catch(() => {})
  }

  /** wait for something, but never longer than this */
  const upTo = async (wait: Promise<void>, ms: number) => {
    let timer: NodeJS.Timeout | undefined
    await Promise.race([wait.catch(() => {}), new Promise<void>((r) => { timer = setTimeout(r, ms) })])
    clearTimeout(timer)
  }

  const finish = (m: Meeting, status: NoteStatus) => {
    if (m.state === 'stopped') p.store.updateMeeting(m.id, { state: 'done' })
    live.delete(m.id)
    if (status === 'empty') live.set(m.id, { status, draft: '' })
    send(view(m.id))
    p.changed(m.id)
  }

  // Keep the same promise while the queue pauses and retries a summary. Titles also use 'enhance'.
  const writes = new Map<string, Promise<void>>()
  const queueWrite = (id: string, note?: string, allowPartial = false, options?: NotesModelOptions) => {
    const pending = writes.get(id)
    if (pending) return pending
    const meeting = p.store.meeting(id)
    if (meeting?.transcriptionPending && (meeting.transcriptionDeferred || meeting.transcriptionState || meeting.source==='audio-file') && !allowPartial) return Promise.resolve()
    console.info('NOTES', `queued the notes of ${id}`)
    stopped.delete(id)
    const done = p.queue.enqueue((signal) => write(id, signal, false, note, options), 'enhance', id, step => {
      if (stopped.has(id)) return
      const last = live.get(id)
      if (last?.status !== 'waiting' || last.step !== step || last.reading) set(id, 'waiting', '', undefined, step)
    }, { modelReady: !!options?.model }).catch(() => {}).finally(() => {
      if (writes.get(id) === done) writes.delete(id)
    })
    writes.set(id, done)
    return done
  }

  /** each meeting's notes after it stopped, until they are written */
  const afterStop = new Map<string, Promise<void>>()
  p.onStop((m) => {
    // The saved recording queues its notes when the full transcript is ready.
    if (m.transcriptionDeferred || m.summaryManual || afterStop.has(m.id) || writes.has(m.id)) return
    stopped.delete(m.id)
    // The summary starts only after the transcript and speaker passes.
    set(m.id, 'waiting', '', undefined, 'transcribing')
    const done = Promise.resolve().then(async () => {
      await p.transcribed(m.id)
      // the names from the call are quick; a stuck pass never holds the notes back for long
      if (p.named) await upTo(p.named(m.id), p.namesWaitMs ?? NAMES_WAIT_MS)
      // then who is who by voice, so the summary is written with them (resumed meanwhile: it waits for the next stop)
      if (p.voiced && !resuming.has(m.id) && afterStop.get(m.id) === done) await Promise.resolve().then(() => p.voiced!(m.id)).catch((e) => console.error('telling the voices apart failed; the notes are written without them', e))
      if (!resuming.has(m.id) && afterStop.get(m.id) === done) await queueWrite(m.id)
    }).catch((e) => console.error('notes after the meeting failed', e)).finally(() => { if (afterStop.get(m.id) === done) afterStop.delete(m.id) })
    afterStop.set(m.id, done)
  })

  const notes = {
    subscribe(listener: (view: NoteView) => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    /** the meetings whose summary is waiting or being written */
    active: () => [...live].filter(([, n]) => n.status === 'waiting' || n.status === 'writing').map(([id]) => id),
    busy: () => afterStop.size > 0 || writingPeople.size > 0 || [...live.values()].some(n => n.status === 'waiting' || n.status === 'writing'),
    writing: () => writingPeople.size > 0,
    catchUpGists: gists.catchUp,
    stopGists: gists.stop,
    view,
    status: rowStatus,
    /** what holds the meeting's waiting status back for now (NoteView.held), for its row */
    held,
    dismissPeopleChange(id: string, membership: string) {
      if (changedMembership(id) === membership) p.store.setDismissedAttendees(id, membership)
      send(view(id))
    },
    /**
     * A user stop is final; queue preemption for a recording still resumes later. While the summary is written it
     * stops the summary. Before that, while the meeting is still finished off after its recording, it stops all of
     * that too (stopFinishing), and whatever the notes model was reading of the meeting.
     */
    stop(id: string): Promise<void> {
      const pending = stopping.get(id)
      if (pending) return pending
      const now = live.get(id)
      if (!now || (now.status !== 'waiting' && now.status !== 'writing')) return Promise.resolve()
      const finishing = now.status === 'waiting' && now.step === 'transcribing'
      const transcriptOnly = !!now.transcriptOnly
      stopped.add(id)
      afterStop.delete(id)
      const m = p.store.meeting(id)
      // Read the tail state before stopFinishing marks even a whole transcript pending again.
      const tail = !m?.transcriptionPending ? 'done' : finishing ? 'cancelled' : 'pending'
      const voices = finishing ? 'cancelled' : p.voicesPending?.(id) ? 'pending' : 'done'
      const summary = transcriptOnly ? 'not-requested' : 'cancelled'
      console.info('NOTES', `stop meeting=${id} by=user tail=${tail} voices=${voices} summary=${summary}`)
      if (m?.state === 'stopped') { p.store.updateMeeting(id, { state: 'done' }); p.changed(id) }
      set(id, 'stopped')
      // asked at once, not a tick later: what would start by itself must find the meeting stopped
      let rest: Promise<void> = Promise.resolve()
      if (finishing && p.stopFinishing) { try { rest = p.stopFinishing(id, transcriptOnly) } catch (e) { rest = Promise.reject(e) } }
      // the summary goes, and with it the notes model's last read of the meeting's transcript (waiting, or under way):
      // stopped, nothing of the meeting keeps the model busy
      const model = finishing ? [p.queue.cancelAnalysis(id)] : [p.queue.cancelAnalysis(id, 'enhance'), p.queue.cancelAnalysis(id, 'readahead')]
      const settled = Promise.all([...model, rest.catch((e) => console.error('stopping what follows the recording failed', id, e))]).then(() => {}).finally(() => { stopping.delete(id) })
      stopping.set(id, settled)
      return settled
    },
    /**
     * A meeting the person stopped while it was finished off, with the rest of its transcript now read from the
     * recording because they asked: its voices are told apart as after Stop (the note says Transcribing, and Stop
     * stops it again), then the summary is written if that is what they asked for.
     */
    finishOff(id: string, voices: Promise<void>, summary?: { note?: string } & NotesModelOptions): Promise<void> {
      if (resuming.has(id) || afterStop.has(id) || writes.has(id) || p.store.meeting(id)?.state === 'recording') return Promise.resolve()
      stopped.delete(id)
      set(id, 'waiting', '', undefined, 'transcribing', { transcriptOnly: !summary })
      const done = voices.catch((e) => console.error('telling the voices apart failed', e)).then(async () => {
        // stopped or recorded again meanwhile
        if (resuming.has(id) || afterStop.get(id) !== done) return
        if (summary) {
          // Keep automatic writes on hold until the saved transcription and voices have both finished.
          if (p.store.meeting(id)?.summaryOnContinue) p.store.updateMeeting(id, { summaryManual: false, summaryOnContinue: false })
          await queueWrite(id, summary.note, true, summary)
          return
        }
        // only the transcript was asked for: the summary stays theirs to ask for
        if (currentNotes(id).enhanced == null) { stopped.add(id); set(id, 'stopped') }
        else { live.delete(id); send(view(id)); p.changed(id) }
      }).catch((e) => console.error('finishing a continued meeting failed', e)).finally(() => { if (afterStop.get(id) === done) afterStop.delete(id) })
      afterStop.set(id, done)
      return done
    },
    /** Hold obsolete analysis while a finished note is prepared for another recording session. */
    suspendForResume(id: string) {
      const token = {}, restore = afterStop.has(id) || live.get(id)?.status === 'waiting' || live.get(id)?.status === 'writing' || rewriteTimers.has(id) || rewriting.has(id)
      resuming.set(id, token)
      clearTimeout(rewriteTimers.get(id)); rewriteTimers.delete(id)
      const settled = (async () => {
        await p.queue.cancelAnalysis(id)
        await afterStop.get(id)
        // Final read-ahead may have queued after transcription settled.
        await p.queue.cancelAnalysis(id)
        if (resuming.get(id) === token) { live.delete(id); send(view(id)); p.changed(id) }
      })()
      return { settled, release(restart: boolean) {
        if (resuming.get(id) !== token) return
        resuming.delete(id)
        if (restart && restore && !afterStop.has(id)) { live.delete(id); void queueWrite(id) }
      } }
    },
    /** the lines changed (echo lines shown again): the window hears the notes again */
    refresh(id: string) { send(view(id)) },
    renamed(id: string, before: Meeting['attendees'], after: Meeting['attendees']) {
      const used = writingPeople.get(id)
      if (used?.stamp === stamp(before)) used.stamp = stamp(after)
      notes.applyPeople(id)
    },
    /** Resolves when the summary finishes, including any wait for the transcript. */
    written: (id: string): Promise<void> | undefined => afterStop.get(id) ?? writes.get(id),
    /**
     * People added or removed after the notes were written (by hand, or seen in the call): unedited notes are written
     * again on their own, once the changes settle, out of sight. Edited notes keep the "People changed" hint instead.
     */
    applyPeople(id: string, retitle = true) {
      if (p.store.meeting(id)?.summaryManual) { send(view(id)); return }
      const refreshTitle = retitle || rewriteTimers.has(id)
      clearTimeout(rewriteTimers.get(id)); rewriteTimers.delete(id)
      const due = () => { const n = currentNotes(id); return !resuming.has(id) && p.store.meeting(id)?.state !== 'recording' && n.enhanced != null && !n.edited && !live.has(id) && !rewriting.has(id) && changedMembership(id) != null }
      const titleDue = () => refreshTitle && !resuming.has(id) && p.store.meeting(id)?.state !== 'recording' && p.store.meeting(id)?.titleSource === 'auto'
      if (!due() && !titleDue()) { send(view(id)); return }
      rewriteTimers.set(id, setTimeout(() => {
        rewriteTimers.delete(id)
        // edited meanwhile: the hint shows instead
        if (!due()) { if (titleDue()) queueTitle(id); send(view(id)); return }
        rewriting.add(id)
        // people that changed while it was written get one more go
        p.queue.enqueue((signal) => write(id, signal, true), 'enhance', id).catch(() => {}).finally(() => { rewriting.delete(id); notes.applyPeople(id, false) })
      }, p.peopleRewriteMs ?? PEOPLE_REWRITE_MS))
      send(view(id))
    },
    /** the open note kept its unsaved edits over a rewrite: those were written with the old people, so the hint comes back */
    keptEdits(id: string) {
      if (!stampBefore.has(id)) return
      p.store.setWrittenWith(id, stampBefore.get(id)!)
      stampBefore.delete(id)
      send(view(id))
    },
    /**
     * Another app (MCP) replaces a side; changed() is told, as for notes written here. It leaves the editor's revisions alone, so the next keystroke still saves, and
     * never overwrites an edit not saved yet or a summary being written.
     */
    replace(id: string, side: NoteSide, md: string): 'saved' | 'busy' | 'too-long' | 'failed' {
      if (!p.store.meeting(id)) return 'failed'
      if (md.length > NOTES_MAX) return 'too-long'
      const status = live.get(id)?.status
      if (edits.get(id)?.[side]?.text !== undefined || (side === 'enhanced' && (status === 'waiting' || status === 'writing'))) return 'busy'
      const from = currentNotes(id)[side] ?? ''
      try { p.store.setNotes(id, side === 'mine' ? { mine: md } : { enhanced: md, edited: true }) } catch (e) { console.error('notes from another app were not saved', id, side, e); return 'failed' }
      send({ ...view(id), replaced: { side, from } })
      // the lists and search hear it too (the meeting is looked at again for search by meaning)
      p.changed(id)
      return 'saved'
    },
    setMine: (id: string, md: string, revision?: number) => saveEdit(id, 'mine', md, revision),
    /** My notes from the iPhone: a new revision, and an open editor hears what they replaced so it can take them */
    phoneMine: (id: string, md: string) => saveEdit(id, 'mine', md, undefined, { mineFrom: currentNotes(id).mine }),
    setEnhanced: (id: string, md: string, revision?: number) => saveEdit(id, 'enhanced', md, revision),
    retryDrafts,
    pendingDraftId: () => [...edits].find(([, sides]) => Object.values(sides).some((v) => v.text !== undefined))?.[0],
    forgetDrafts: (id: string) => { edits.delete(id) },
    /** "Write again": the same job, now (after anything already waiting) */
    async writeAgain(id: string, note?: string, allowPartial = false, options?: NotesModelOptions) {
      const pending = stopping.get(id)
      if (pending) await pending
      if (resuming.has(id) || p.store.meeting(id)?.state === 'recording') return Promise.resolve()
      if (!retryDrafts(id)) return Promise.resolve()
      const s = live.get(id)?.status
      if (s === 'waiting' || s === 'writing') return notes.written(id)
      return queueWrite(id, note, allowPartial, options)
    },
    /** at launch: meetings a quit or crash left without notes get them now, one at a time */
    recover() {
      for (const m of p.store.unenhancedMeetings()) if (!m.summaryManual && !live.has(m.id) && !resuming.has(m.id)) void queueWrite(m.id)
    },
  }
  return notes
}
export type Notes = ReturnType<typeof hookNotes>
