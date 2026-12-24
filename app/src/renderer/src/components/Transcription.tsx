import { ActionTooltip } from './ActionTooltip'
import { Circle, Loader } from './Icons'
import { t } from '../../../shared/i18n'
import { transcriptionLabel, type TranscriptionState } from '../../../shared/transcription'
import { SwapText } from './Swap'
import { useSwapGuard } from '../useSwapGuard'

/**
 * Stop stops what the label says is going on: a saved recording being transcribed, a meeting being finished off after
 * its recording (its last words, the names, the voices: all of it), or the summary. Without onStop it only says so.
 * A held job shows the reason beside a still dot. Stop remains available.
 */
export function TranscriptionControl({state,onStop,summary,waiting,arriving=false,leaving=false}:{state?:TranscriptionState;onStop?:()=>void;summary?:string;waiting?:string;arriving?:boolean;leaving?:boolean}) {
  const guard = useSwapGuard(summary ? 'summarizing' : 'transcribing')
  if(!onStop)return <span role="status" data-testid="transcription-status" className="ghost-btn note-resume-action pointer-events-none">
    <Loader className="flex-none" size={12} />
    <SwapText text={t('Transcribing…')}/>
  </span>
  const title=summary?t('Stop summarizing'):state==='preparing'?t('Cancel'):t('Stop transcription')
  return <ActionTooltip visibleText=".swap-text" label={waiting}><button {...guard} className="ghost-btn note-resume-action meeting-status" data-processing="true" aria-busy="true" aria-description={waiting} data-arriving={arriving || undefined} data-leaving={leaving || undefined} inert={leaving || undefined} aria-hidden={leaving || undefined} data-testid={summary?'summary-stop':'transcription-stop'} aria-label={title} onClick={onStop}>
    {state !== 'preparing' && <span className="meeting-progress" aria-hidden="true">
      {waiting ? <span className="meeting-waiting-dot"><Circle size={6} fill="currentColor" /></span> : <Loader size={12} />}
      <span className="swap-text">{waiting ?? summary ?? t('Transcribing')}</span>
    </span>}
    <span className="meeting-stop" aria-hidden="true">
      <span className="summary-stop-square" />
      <span className="swap-text">{state === 'preparing' ? t('Cancel') : t('Stop')}</span>
    </span>
  </button></ActionTooltip>
}

export type TranscriptNotice =
  | { kind: 'after-call' }
  | { kind: 'manual-call' }
  | { kind: 'waiting'; state: 'waiting-model' | 'waiting-recording' }
  | { kind: 'transcribe'; state: 'manual' | 'stopped' | 'error'; run: () => void; disabled: boolean }
  | { kind: 'upload'; run: () => void }

export function transcriptionNotice(state: TranscriptionState | null | undefined, run: () => void, disabled: boolean): TranscriptNotice | undefined {
  if (state === 'waiting-model' || state === 'waiting-recording') return { kind: 'waiting', state }
  // only where the person has to act: with no job state the live transcript is still being finished, or a cut-off one
  // is picked up again at launch, so Yogurt is on it
  if (state === 'manual' || state === 'stopped' || state === 'error') return { kind: 'transcribe', state, run, disabled }
}

/** what the Transcript tab of a note says about its transcription, if anything */
export function noteTranscriptNotice(m: { transcriptionState?: TranscriptionState | null; transcriptionPending?: boolean; transcriptionDeferred?: boolean; stopSavePending?: boolean },
  o: { recording: boolean; hasAudio: boolean; hasTranscript: boolean; run: () => void; upload: () => void }): TranscriptNotice | undefined {
  if (o.recording && m.transcriptionDeferred && m.transcriptionPending) return { kind: m.transcriptionState === 'manual' ? 'manual-call' : 'after-call' }
  if (o.hasAudio && (m.transcriptionPending || !o.hasTranscript || m.transcriptionState === 'error') || m.transcriptionState === 'waiting-model' || m.transcriptionState === 'waiting-recording')
    return transcriptionNotice(m.transcriptionState, o.run, o.recording || !!m.stopSavePending)
  if (!o.hasAudio && m.transcriptionState === 'error') return { kind: 'upload', run: o.upload }
}

export function TranscriptionNotice({ notice, centered, hasLines }: { notice: TranscriptNotice; centered: boolean; hasLines: boolean }) {
  if (notice.kind === 'manual-call' || notice.kind === 'after-call' || notice.kind === 'waiting') return <p role="status" className={centered ? undefined : 'transcription-notice text-xs text-muted'}>{notice.kind === 'manual-call' ? t('You can transcribe this call when you are ready.') : notice.kind === 'after-call' ? t('Yogurt will transcribe this call after you stop recording.') : transcriptionLabel(notice.state)}</p>

  const upload = notice.kind === 'upload'
  const message = upload ? t("Yogurt couldn't read this audio file.") : transcriptionLabel(notice.state)
  const label = upload ? t('Upload a file') : notice.state === 'error' ? t('Try again') : notice.state === 'stopped' && hasLines ? t('Continue transcription') : t('Transcribe')
  return <div data-testid={upload ? 'upload-preparation-failed' : 'transcription-notice'} data-state={upload ? 'failed' : undefined} role={upload ? 'alert' : undefined}
    className="inline-error transcription-notice">
    <span role={upload ? undefined : 'status'}>{message}</span>
    <button type="button" className="workspace-button" data-testid={upload ? undefined : 'transcription-continue'} disabled={!upload && notice.disabled} onClick={notice.run}>
      {label}
    </button>
  </div>
}
