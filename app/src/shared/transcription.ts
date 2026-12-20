import { t } from './i18n'
export type TranscriptionState = 'manual' | 'preparing' | 'queued' | 'transcribing' | 'waiting-model' | 'waiting-recording' | 'stopped' | 'error' | 'done'
/**
 * A recorded meeting the person stopped while it was finished off after its recording (its last words, the names,
 * the voices), not continued yet. A saved recording they stopped (an upload, a call transcribed afterwards) is not
 * one: its summary is written from what there is when asked for.
 */
export const stoppedAfterRecording = (m?: { transcriptionPending?: boolean; transcriptionState?: TranscriptionState | null; summaryManual?: boolean; transcriptionDeferred?: boolean; source?: string | null } | null): boolean =>
  !!m && !!m.transcriptionPending && m.transcriptionState === 'stopped' && !!m.summaryManual && !m.transcriptionDeferred && m.source !== 'audio-file'
export const transcriptionBusy = (state?: TranscriptionState | null) => !!state && ['preparing','queued','transcribing','waiting-model','waiting-recording'].includes(state)
export function transcriptionLabel(state?: TranscriptionState | null) {
  return state === 'manual' ? t('You can transcribe this call when you are ready.') : state === 'preparing' ? t('Preparing audio…') : state === 'waiting-model' ? t('Waiting for the speech model') : state === 'waiting-recording' ? t('Waiting for recording to stop') : state === 'stopped' ? t('Transcription stopped.') : state === 'error' ? t("Yogurt couldn't transcribe this file.") : state && state !== 'done' ? t('Transcribing…') : undefined
}
