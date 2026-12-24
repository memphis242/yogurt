import { stoppedAfterRecording } from '../shared/transcription'
import type { Store } from './store'
import type { NotesModelOptions } from './notes/model'

export { stoppedAfterRecording }

/**
 * After a recording stops and before its summary, the meeting is finished off: the last words are transcribed, echoes
 * are swept, the call's names are worked out, the voices are told apart. The note says Transcribing for all of it, and
 * Stop there stops all of it, so the person has the computer back.
 *
 * Nothing is lost by that. The recorder always finishes its files, the lines read so far stay, and the meeting's
 * transcription is left stopped the way a stopped saved recording is: the note offers Continue transcription, which
 * reads the rest from the recording (from where each track's lines end), names it from the call's saved readings and
 * tells the voices apart. An automatic summary follows Continue. Generate summary finishes the transcript first
 * even for a meeting with summaries set to manual. Nothing restarts just because the app opens.
 */
export function createFinishingPass(d: {
  store: Pick<Store, 'meeting' | 'updateMeeting'>
  /** the recorder's files are final. Never cut short: everything else is recovered from them */
  recorded: (id: string) => Promise<void>
  /** stops the reading of the last words now (asr stopTranscript, and a saved-recording job of the same meeting) */
  stopTranscript: (id: string) => Promise<unknown>
  /** the call's names are in for the lines there are, and its readings are kept with the meeting */
  named: (id: string) => Promise<void>
  voices: { stop(id: string): Promise<void>; run(id: string): Promise<void>; forSummary(id: string): Promise<void> }
  /** reads the rest from the saved recording (savedTranscription start); false: not now */
  transcribe: (id: string) => boolean | Promise<boolean>
  /**
   * the rest of the transcript is in: the note says Transcribing while the voices are told apart (Stop stops that
   * too), then the summary is written if it was asked for (notes finishOff)
   */
  finish: (id: string, voices: Promise<void>, summary?: { note?: string } & NotesModelOptions) => unknown
  changed: (id: string) => void
}) {
  /** stopped meetings continued by hand, until the rest of their transcript is in: with the summary asked for, or (null) without */
  const asked = new Map<string, ({ note?: string } & NotesModelOptions) | null>()
  /** stops still settling (the recorder finishing its files): continuing a meeting in that moment waits for its stop */
  const stops = new Map<string, Promise<void>>()
  const mark = (id: string, transcriptOnly: boolean) => {
    const meeting = d.store.meeting(id)
    if (!meeting) return
    // Both the final mark and a second Stop during voices must keep the original summary choice.
    const summaryOnContinue = !transcriptOnly && (!meeting.summaryManual || !!meeting.summaryOnContinue)
    d.store.updateMeeting(id, { transcriptionPending: true, transcriptionState: 'stopped', summaryManual: true, summaryOnContinue })
    d.changed(id)
  }
  return {
    /** Stop, pressed while the meeting is finished off. Resolves when nothing of it runs any more */
    stop(id: string, transcriptOnly = false): Promise<void> {
      const pending = stops.get(id)
      if (pending) return pending
      // first, and at once: whatever would start by itself from here on asks the meeting and finds it stopped
      mark(id, transcriptOnly)
      const transcript = d.stopTranscript(id), voices = d.voices.stop(id)
      const done = (async () => {
        await transcript
        await d.recorded(id)
        await d.named(id)
        await voices
        // a transcript that came out whole in the same moment said so: the meeting was stopped all the same
        mark(id, transcriptOnly)
      })().catch((e) => console.error('stopping what follows a recording failed', id, e)).finally(() => { if (stops.get(id) === done) stops.delete(id) })
      stops.set(id, done)
      return done
    },
    /**
     * Generate summary on a meeting stopped this way: the rest of it first (transcript, names, voices), then the
     * summary. false: not one of these, so the summary is written from what there is, as before.
     */
    summarize(id: string, note?: string, options?: NotesModelOptions): boolean {
      if (!stoppedAfterRecording(d.store.meeting(id))) return false
      asked.set(id, { note, ...options })
      // at once, so the note says so at once; pressed in the moment after Stop, once that has settled
      const stopping = stops.get(id)
      let reading: Promise<boolean>
      try { reading = stopping ? stopping.then(() => d.transcribe(id)) : Promise.resolve(d.transcribe(id)) } catch (e) { reading = Promise.reject(e) }
      void reading.then((started) => { if (!started) asked.delete(id) }, () => asked.delete(id))
      return true
    },
    /** Continue waits for Stop to settle, then resumes the work that was interrupted. */
    async continues(id: string): Promise<void> {
      await stops.get(id)
      const meeting = d.store.meeting(id)
      if (stoppedAfterRecording(meeting)) asked.set(id, meeting?.summaryOnContinue ? {} : null)
    },
    /**
     * A saved recording's transcript is whole. true: it was one of these, continued by hand, and what is left of
     * finishing it off is done here (false: the caller has the voices told apart, as for any saved recording)
     */
    transcribed(id: string): boolean {
      const summary = asked.get(id)
      if (!asked.delete(id)) return false
      d.finish(id, summary ? d.voices.forSummary(id) : d.voices.run(id), summary ?? undefined)
      return true
    },
    /** the continuing did not start, was stopped, or the meeting is recorded again: nothing follows it here */
    forget(id: string) { asked.delete(id) },
  }
}
