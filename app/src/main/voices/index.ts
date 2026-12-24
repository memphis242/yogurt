import { setImmediate as yieldThread } from 'node:timers/promises'
import type { Meeting, Store } from '../store'
import type { Queue } from '../notes/queue'
import { inRoom, micBlank } from '../../shared/micVoice'
import { LABEL, nameVoices, unnamed } from './assign'
import { namesByUnmuted, unmutedPoints } from './unmuted'
import type { VoicesRequest } from './worker'
import { otherAttendees } from './attendees'
import { speakerName } from '../speakerName'

/**
 * Who said what, told apart by voice once a meeting is over. Runs after the transcript is final and the call app's
 * names are in, before the summary is written (the summary uses the names, and a summarised meeting may have its
 * audio removed). Lines with no name get one (assign.ts); a call's real names stand, apart from its one check against
 * its voices (learned.ts).
 *
 * A room heard on one microphone (nothing from a call, shared/micVoice.ts inRoom) is what gets told apart, on the mic's
 * track: with two or more voices every one of them gets a number, the person's own too (nobody is guessed to be
 * "You"); with one voice the lines stay as they are. An uploaded file is numbered the same way. On a call the mic is
 * the person and only the other side is told apart. With no app names, one other attendee names its lines without
 * listening; two or more give a cap on its numbered voices, since not everyone listed speaks. Without attendees the
 * lines stay as they are. Zoom's names from who was unmuted (unmuted.ts) still name voices where they can.
 * Catch-up repeats a call with a changed attendee cap while its recording is here, replacing only numbers and unnamed lines.
 *
 * Each pass is a job in the model queue (notes/queue.ts), so it never runs next to the notes model's work, and on a
 * small Mac never while a meeting records. Listening can start while the meeting records (precompute.ts).
 * Nothing about a voice is kept once the pass is done.
 */

/**
 * The grouping in use. Raised when it changes, so meetings told apart by an older one are done again where their
 * recording is still on the computer (catchUp), filling in only the lines that have no name. 2: lines under half a
 * second get a voice too (they were left as the person's own, or as Them).
 */
export const VOICES_VERSION = 2

/** The summary waits this long for the voices, so it is written with them; past it the summary goes first and the labels land after it */
export const VOICES_WAIT_MS = 2 * 60_000

/** Meetings looked at in one go by the catch-up before the thread is given back (every key press and click goes through it) */
const SLICE_MS = 10

type Told = { turns: Array<{ startMs: number; endMs: number; voice: number }>; voices: number; short?: { byVoice: number; byNeighbour: number }; windows?: { embedded: number; known: number }
  /** a call asked with names: the lines whose voice gives them another name */
  named?: Array<{ startMs: number; endMs: number; name: string; was: string | null }> }
/** One recording's voices told apart (process.ts runs the worker); rejects when stopped through the signal */
export type TellApart = (request: VoicesRequest, signal: AbortSignal) => Promise<Told>

export function hookVoices(p: {
  store: Pick<Store, 'meeting' | 'segments' | 'setSegmentSpeakers' | 'speakerOrder' | 'recordingSpeakers'>
  /** the person's own names, never another voice's */
  myNames?: () => string[]
  queue: Pick<Queue, 'enqueue' | 'later' | 'cancelAnalysis'>
  /** telling speakers apart is on in Settings */
  on: () => boolean
  /** the voice model's file once it is downloaded and checked (model.ts) */
  model: () => string | undefined
  /** a side's recording (the other side's on a call, the mic's for a room), or null when there is none */
  trackFile: (id: string, track: 'me' | 'them') => string | null
  /**
   * what was listened to while the meeting was recorded (precompute.ts): the windows known already and the audio in
   * memory of ones that are not, so the pass has little or nothing left to listen to; and the word that it is done
   */
  early?: { ready(id: string, track: 'me' | 'them', spans: Array<{ startMs: number; endMs: number }>): { known: Array<[string, Float32Array]>; clips: Array<[string, Float32Array]>; early: number }; done(id: string): void }
  /** the meetings that had a pass, kept between starts, so each is told apart once without being asked (passed.ts) */
  passed?: { version(id: string): number | undefined; maxVoices?(id: string): number | undefined; add(id: string, version: number, maxVoices?: number): void }
  /** every finished meeting, newest first: the ones never told apart whose recording is still here are done by themselves */
  meetings?: () => string[]
  /**
   * the meetings whose lines, attendees, own address or unmuted data were written since this was last asked (touched.ts). With it
   * the catch-up remembers a meeting it found nothing to do for, and reads it again only once it is named here;
   * without it nothing is remembered
   */
  touched?: () => string[]
  /** how the catch-up gives the thread back between slices (tests count them) */
  pause?: () => Promise<unknown>
  /** the recorder, which decodes its own files */
  helper: () => string
  tellApart: TellApart
  /** lines got their names: the window reads them again, and the summary may be due */
  changed: (id: string) => void
  /** the voices had their say on a meeting, or have none to give (off, nothing due, gave up): the call's names take their last step */
  after?: (id: string) => void
  /**
   * the meeting's transcription is stopped, with the rest still in its recording: nothing is told apart, and the
   * call's names do not take their last step, until the transcript is whole (both read the whole of it)
   */
  stopped?: (id: string) => boolean
  /** off: nothing runs (fake mode, unless a test asks for voices) */
  off?: boolean
  /** a test's stand-in for the model: no download, no worker; each line of the other side another voice, in turn,
   * with the same naming and refresh as the real thing */
  fake?: boolean
  /** a function: Settings → Speed can change it while Yogurt runs */
  summaryWaitMs?: number | (() => number)
  log?: (msg: string) => void
}) {
  const log = p.log ?? ((s: string) => console.info(s))
  const runs = new Map<string, Promise<void>>()
  /** passes the person stopped (stop): what follows a pass does not follow these */
  const halted = new Set<string>()
  /** The store resolves display names before this list is read; an absent head count leaves the pass uncapped. */
  const capOf = (m: Meeting) => otherAttendees(m, p.myNames?.() ?? []).length || undefined
  /**
   * The mic in a room, the other side on a call or upload. Rooms and uploads have no cap; an unnamed call uses the
   * other attendees as its cap. A changed cap opens old numbers too, while real names stand. Lines are read once here.
   */
  const sideOf = (id: string, m = p.store.meeting(id)) => {
    const all = p.store.segments(id), room = inRoom(all), track: 'me' | 'them' = room ? 'me' : 'them'
    // a grouping change fills only unnamed lines; a cap change opens numbers too
    const older = (p.passed?.version(id) ?? VOICES_VERSION) < VOICES_VERSION
    const lines = all.filter(s => s.track === track)
    // a call whose app names people is left to those names: on call audio one voice can sound like two, and a number
    // beside the real names (the same person as Speaker 1 and Speaker 2) is worse than no name
    const named = !room && lines.some(s => !unnamed(s.speaker) && !LABEL.test(s.speaker!))
    // an uploaded recording is one file with no call behind it (a voice memo of a room), kept on the other side's track:
    // it is numbered like a room (#328)
    const call = !room && m?.source !== 'audio-file'
    const maxVoices = call && !named && m ? capOf(m) : undefined
    const replace = call && !named && maxVoices !== p.passed?.maxVoices?.(id)
    const single = maxVoices === 1 && m ? speakerName(otherAttendees(m, p.myNames?.() ?? [])[0].name) : null
    const numbers = room || !call || (maxVoices ?? 0) >= 2
    const open = room ? micBlank : replace ? (s: string | null) => unnamed(s) || LABEL.test(s ?? '') : unnamed
    return { room, track, open, fill: older && !replace, named, lines, numbers, maxVoices, replace, single }
  }
  /** the name the call app gave a line; none for a line with no name, or a number from an older pass */
  const given = (speaker: string | null) => (unnamed(speaker) || LABEL.test(speaker!) ? null : speaker)
  /**
   * A call the call app named people on: its names are checked against its voices, once (learned.ts). The app names
   * one person at a time, so a word said over someone else has the wrong name and some lines have none.
   */
  const learns = (id: string, side: ReturnType<typeof sideOf>) =>
    // with one person named there is no one to tell their voice apart from
    side.named && !side.numbers && p.passed?.version(id) === undefined && new Set(side.lines.map(s => given(s.speaker)).filter(Boolean)).size >= 2
  /** who Zoom showed unmuted through the call, for naming its voices (#230) */
  const unmuted = (id: string) => unmutedPoints(p.store.recordingSpeakers(id), p.myNames?.() ?? [])
  /**
   * One look at a meeting, its lines read once: the side to tell apart, whether its names are checked against its
   * voices (learns), and whether it is due. Finished rooms and uploads with unnamed lines are due. An unnamed call
   * needs one usable attendee name, a head count of at least two, or Zoom unmuted data. A changed cap opens its numbers
   * too. Removing the head count leaves the lines as they are unless Zoom can name them, and records no cap.
   * Nothing runs before it ends.
   */
  const look = (id: string) => {
    const m = p.store.meeting(id)
    if (!m || (m.state !== 'stopped' && m.state !== 'done')) return undefined
    const side = sideOf(id, m), checked = learns(id, side)
    const zoom = !side.named && !side.numbers && side.maxVoices !== 1 && unmuted(id).some(u => u.open?.length)
    const due = checked || (!side.named && ((side.lines.some(s => side.open(s.speaker)) && (!!side.single || side.numbers || zoom)) || (side.replace && side.maxVoices === undefined)))
    const noAudio = side.maxVoices === 1 || (side.replace && side.maxVoices === undefined && !zoom)
    return { side, learns: checked, due, noAudio }
  }

  const pass = async (id: string, signal: AbortSignal) => {
    if (!p.on()) return
    const first = look(id)
    if (!first?.due) return
    if (first.noAudio) {
      const named = first.side.single ? first.side.lines.filter(s => first.side.open(s.speaker)).map(s => ({ id: s.id, speaker: first.side.single! })) : []
      if (named.length) {
        p.store.setSegmentSpeakers(named)
        p.store.speakerOrder(id, first.side.single)
        p.changed(id)
      }
      p.passed?.add(id, VOICES_VERSION, first.side.maxVoices)
      p.early?.done(id)
      return
    }
    const embedding = p.fake ? '' : p.model()
    if (embedding === undefined) { log('voices: the voice model is not on this computer yet'); return }
    const { room, track, maxVoices } = first.side
    const file = p.trackFile(id, track)
    if (!file) { log(`voices: no recording of ${room ? 'the microphone' : 'the other side'}`); return }
    const started = Date.now()
    if (first.learns) {
      const before = first.side.lines
      const spans = before.map(s => ({ startMs: s.startMs, endMs: s.endMs }))
      const pre = p.early?.ready(id, track, spans)
      const told: Told = p.fake ? { turns: [], voices: 0, named: [] } : await p.tellApart({ file, helper: p.helper(), embedding, spans, names: before.map(s => given(s.speaker)), ...(pre ? { known: pre.known, clips: pre.clips } : {}) }, signal)
      signal.throwIfAborted()
      if (p.store.meeting(id)?.state === 'recording') return
      // read again: a name that came or changed while this ran stands
      const now = sideOf(id).lines
      const named = (told.named ?? []).flatMap(n => {
        const line = now.find(l => l.startMs === n.startMs && l.endMs === n.endMs)
        return line && given(line.speaker) === n.was ? [{ id: line.id, speaker: n.name, filled: n.was === null }] : []
      })
      if (named.length) {
        p.store.setSegmentSpeakers(named.map(({ id, speaker }) => ({ id, speaker })))
        for (const name of new Set(named.map(n => n.speaker))) p.store.speakerOrder(id, name)
        p.changed(id)
      }
      p.passed?.add(id, VOICES_VERSION)
      p.early?.done(id)
      const filled = named.filter(n => n.filled).length, total = (told.windows?.embedded ?? 0) + (told.windows?.known ?? 0)
      // counts only: main.log is pasted into public issues
      log(`voices: a call's names checked against its voices in ${Math.round((Date.now() - started) / 1000)} s: ${named.length - filled} of ${now.length} lines given another name, ${filled} with no name given one${told.windows ? `; ${told.windows.known} of ${total} windows were listened to while the meeting was recorded` : ''}`)
      return
    }
    // every line of that side, named or not: names already there carry over to the rest of their voice
    const spans = first.side.lines.map(s => ({ startMs: s.startMs, endMs: s.endMs }))
    const pre = p.early?.ready(id, track, spans)
    const { turns, voices, short, windows } = p.fake ? await fakeVoices(spans) : await p.tellApart({ file, helper: p.helper(), embedding, spans, ...(maxVoices === undefined ? {} : { maxVoices }), ...(pre ? { known: pre.known, clips: pre.clips } : {}) }, signal)
    // stopped for a recording: the queue runs it again from the start afterwards
    signal.throwIfAborted()
    // read again: the call app's names may have come while this ran, and they stand
    const now = sideOf(id), lines = now.lines
    if (p.store.meeting(id)?.state === 'recording' || now.track !== track || now.named || now.maxVoices !== maxVoices) return
    // on a call, who the app showed unmuted names voices it never marked talking (#230)
    const known = room ? undefined : namesByUnmuted(turns, unmuted(id))
    const named: Array<{ id: number; speaker: string | null }> = nameVoices(lines, turns, voices, { open: now.open, fill: now.fill, known, numbers: now.numbers })
    // one voice now, or a line with no audio: an old number no longer says who spoke
    if (now.replace) for (const l of lines) if (LABEL.test(l.speaker ?? '') && !named.some(n => n.id === l.id)) named.push({ id: l.id, speaker: null })
    if (named.length) {
      p.store.setSegmentSpeakers(named)
      for (const name of new Set(named.map(n => n.speaker))) p.store.speakerOrder(id, name)
      p.changed(id)
    }
    // counts only: main.log is pasted into public issues
    p.passed?.add(id, VOICES_VERSION, maxVoices)
    p.early?.done(id)
    const total = (windows?.embedded ?? 0) + (windows?.known ?? 0)
    log(`voices: ${voices} told apart in ${Math.round((Date.now() - started) / 1000)} s, ${named.length} of ${lines.length} lines of ${room ? 'the microphone (a room)' : 'the other side'} named${short && voices >= 2 ? `; short lines: ${short.byVoice} by their own voice, ${short.byNeighbour} by the line next to them` : ''}${now.fill ? ' (told apart before: only lines with no name were filled in)' : ''}${pre && total ? `; ${pre.early} of ${total} windows were listened to while the meeting was recorded, ${windows?.embedded ?? 0} read from the recording now` : ''}`)
  }

  /** tells the voices of a finished meeting apart (once at a time); resolves when its lines have their names, or it gave up. Never rejects */
  const run = (id: string, low = false): Promise<void> => {
    if (p.stopped?.(id)) return Promise.resolve()
    if (p.off || !p.on()) { p.after?.(id); return Promise.resolve() }
    const pending = runs.get(id)
    if (pending) return pending
    // asked for by name: whatever the catch-up found out about it before no longer counts
    verdicts.delete(id)
    const job = Promise.resolve().then(() => {
        if (halted.has(id) || !look(id)?.due) return
        const queued = p.queue.enqueue(signal => pass(id, signal), 'voices', id)
        // low: behind everything else (a meeting from earlier, caught up on)
        if (low) p.queue.later(id, 'voices')
        return queued
      })
      .catch(e => console.error('voices: telling the voices apart failed', e))
      .finally(() => { runs.delete(id); if (!halted.delete(id)) p.after?.(id) })
    runs.set(id, job)
    return job
  }

  /**
   * What the catch-up found out about a meeting it had nothing to do for, so the meeting is not read again every time:
   * 'no' when its lines give the voices nothing to do, or the side whose recording was missing (only the file is looked
   * for again). Forgotten when the meeting's lines are written (touched), when it is asked for by name (run), when it
   * leaves the list (the Trash, a recording carried on) and, all of them, when the voice model, the setting or the
   * person's own names change. Never kept between starts.
   */
  const verdicts = new Map<string, 'no' | 'me' | 'them'>()
  let basis: string | undefined
  let catching: Promise<void> | undefined, again = false
  const pause = p.pause ?? (() => yieldThread())
  /** what every verdict rests on besides the meeting itself, or nothing when the catch-up does not run at all */
  const standing = () => (p.off || !p.on() || !p.passed || !p.meetings ? undefined : JSON.stringify([p.fake ? '' : p.model(), p.myNames?.() ?? []]))

  const sweep = async () => {
    const now = standing()
    if (now !== basis) verdicts.clear()
    basis = now
    if (now === undefined) return
    /** found due, their recording here: started together once the list is done, as they always were (a pass started alone would be stopped by the next one found) */
    const due = new Set<string>()
    let read = 0, pauses = 0, listed = 0
    const from = performance.now()
    let until = from + SLICE_MS, away = 0
    for (let listAgain = true; listAgain;) {
      listAgain = false
      for (const id of p.touched?.() ?? []) { verdicts.delete(id); due.delete(id) }
      const ids = p.meetings!(), inList = new Set(ids)
      listed = ids.length
      for (const id of [...verdicts.keys(), ...due]) if (!inList.has(id)) { verdicts.delete(id); due.delete(id) }
      for (const id of ids) {
        if (runs.has(id) || due.has(id) || p.stopped?.(id)) continue
        const known = verdicts.get(id)
        if (known === 'no') continue
        if (!known && (p.passed!.version(id) ?? 0) >= VOICES_VERSION) {
          const m = p.store.meeting(id)
          if (!m || m.source === 'audio-file' || capOf(m) === p.passed!.maxVoices?.(id)) {
            if (p.touched) verdicts.set(id, 'no')
            continue
          }
        }
        // found due before, but its recording was not there: only the file is looked for again
        let track = known
        if (!track) {
          const seen = look(id)
          read++
          const ready = p.fake || p.model() !== undefined || seen?.noAudio
          // a call's names are checked against its voices when the call ends, never later by itself: a meeting from
          // before keeps the names it has
          if (seen && p.touched && (!seen.due || seen.learns || !ready)) verdicts.set(id, 'no')
          if (seen?.due && !seen.learns && ready) track = seen.side.track
        }
        if (track) {
          if (p.trackFile(id, track)) { verdicts.delete(id); due.add(id) }
          else if (p.touched) verdicts.set(id, track)
        }
        if (performance.now() < until) continue
        const left = performance.now()
        await pause()
        pauses++; away += performance.now() - left
        // turned off, or another model, while the thread was away: what is left waits for the catch-up that follows
        if (standing() !== basis) return
        until = performance.now() + SLICE_MS
        // something was written meanwhile (a meeting moved to the Trash, a recording carried on): the list is read
        // again, and what was found out so far is kept, so only the rest is looked at
        const written = p.touched?.() ?? []
        if (!written.length) continue
        for (const moved of written) { verdicts.delete(moved); due.delete(moved) }
        listAgain = true
        break
      }
      if (listAgain) continue
      // counts only: main.log is pasted into public issues. Nothing is said when nothing was read (most times)
      if (read) log(`voices: catch-up read ${read} of ${listed} earlier meetings in ${Math.round(performance.now() - from - away)} ms, giving the thread back ${pauses} times; ${due.size} to tell apart`)
      for (const id of ids) {
        if (!due.has(id) || runs.has(id) || p.stopped?.(id)) continue
        log(p.passed!.version(id) === undefined ? 'voices: a meeting recorded earlier is told apart now' : 'voices: a meeting told apart by an older grouping is done again')
        void run(id, true)
      }
    }
  }

  /**
   * Meetings recorded before this, or while the voice model was still downloading: each one whose recording is still
   * on the computer is told apart once, by itself, behind everything else in the queue. It runs after every meeting,
   * so a meeting it has nothing to do for is read once and remembered (verdicts), and the list is gone through a few
   * meetings at a time, the thread given back in between. Asked for while it runs, it goes round once more.
   */
  const catchUp = (): Promise<void> => {
    if (catching) { again = true; return catching }
    // known to be running before its first meeting is read: a call from inside that first slice joins it too
    let done!: () => void
    const whole = catching = new Promise<void>((resolve) => { done = resolve })
    void (async () => {
      try { do { again = false; await sweep() } while (again) }
      catch (e) { console.error('voices: catching up on earlier meetings failed', e) }
      // in the same turn as the last look at `again`: a call that comes next starts a round of its own
      finally { catching = undefined; done() }
    })()
    return whole
  }

  return {
    run,
    catchUp,
    /**
     * For the summary: the same pass, waited on for at most VOICES_WAIT_MS. Past that it resolves anyway, and the pass
     * goes behind the summary in the queue: its labels land afterwards.
     */
    async forSummary(id: string): Promise<void> {
      const job = run(id)
      let timer: NodeJS.Timeout | undefined
      const late = await Promise.race([job.then(() => false), new Promise<boolean>(r => { timer = setTimeout(() => r(true), typeof p.summaryWaitMs === 'function' ? p.summaryWaitMs() : p.summaryWaitMs ?? VOICES_WAIT_MS) })])
      clearTimeout(timer)
      if (late) { log('voices: the summary goes first, the voices are told apart after it'); p.queue.later(id, 'voices') }
    },
    /**
     * The person stopped the meeting: a pass that waits is dropped, one that runs is stopped (its process goes), and
     * the call's names do not take their last step. Resolves once it is gone. The next run starts from the beginning.
     */
    async stop(id: string): Promise<void> {
      const job = runs.get(id)
      if (!job) return
      halted.add(id)
      await p.queue.cancelAnalysis(id, 'voices')
      await job
    },
    pending: (id: string) => runs.has(id),
    /** resolves once no pass is waiting or running for the meeting: its recording is needed until then */
    settled: (id: string): Promise<void> => runs.get(id) ?? Promise.resolve(),
  }
}

/** tests: each line of the other side another voice in turn (two voices), after a moment */
async function fakeVoices(spans: Array<{ startMs: number; endMs: number }>): Promise<Told> {
  await new Promise(r => setTimeout(r, 300))
  return { turns: spans.map((s, i) => ({ ...s, voice: i % 2 })), voices: 2 }
}
