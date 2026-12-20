import type { NoteView, SetupState } from '../../shared/types'
import { t } from '../../shared/i18n'

/** Finishing a transcript and downloading the first model have their own controls. */
export function summaryActivity(notes?: Pick<NoteView, 'status' | 'step'>, setup?: Pick<SetupState, 'notesDownloading' | 'notesError'>) {
  if (notes?.status === 'writing') return 'summarizing'
  if (notes?.status !== 'waiting') return null
  if (notes.step === 'transcribing') return 'transcribing'
  if (setup?.notesError) return 'model-error'
  if (setup?.notesDownloading) return 'model-download'
  return 'summarizing'
}

export function summaryActivityLabel(activity: ReturnType<typeof summaryActivity>): string | undefined {
  switch (activity) {
    case 'summarizing': return t('Summarizing…')
    case 'transcribing': return t('Transcribing…')
    case 'model-error': return t('AI download stopped')
    case 'model-download': return t('Waiting for Yogurt AI to download')
    default: return undefined
  }
}

export function summaryHold(notes?: Pick<NoteView, 'status' | 'step' | 'held'>): string | undefined {
  if (notes?.status !== 'waiting' || notes.step === 'loading') return
  if (notes.held === 'dictation') return t('Waiting for dictation to finish')
  switch (notes.step) {
    case 'queued': return t('Waiting for another task to finish')
    case 'recording': return t('Waiting for recording to stop')
    case 'backlog': return t('Waiting for transcription to catch up')
  }
}

/** One label for the toolbar and the note. Only the note adds progress through the parts. */
export function summaryStep(notes: Pick<NoteView, 'status' | 'step' | 'held' | 'reading' | 'draft'>) {
  const hold = summaryHold(notes)
  if (hold) return { phase: 'held', label: hold } as const
  if (notes.status === 'waiting' && notes.step === 'loading') return { phase: 'loading', label: t('Loading the model…') } as const
  const reading = notes.draft ? undefined : notes.reading
  if (reading) {
    const label = reading === 'notes' ? t('Reading your notes') : t('Reading the transcript')
    if (typeof reading === 'object' && reading.parts.length > 1) {
      const count = t('Part {part} of {of}', { part: reading.current, of: reading.parts.length })
      return { phase: 'parts', label, count, reading } as const
    }
    return { phase: 'reading', label } as const
  }
  if (notes.status === 'waiting') return { phase: 'preparing', label: t('Preparing…') } as const
  return { phase: 'writing', label: t('Summarizing') } as const
}
export type SummaryStep = ReturnType<typeof summaryStep>

/** First summaries and replacements use the same progress and stream. */
export function summaryPresentation(notes: Pick<NoteView, 'status' | 'enhanced' | 'draft'>, transcribing = false) {
  if (transcribing) return notes.enhanced?.trim() ? 'saved' : 'hidden'
  if (notes.status === 'waiting') return 'waiting'
  if (notes.status === 'writing') return notes.draft ? 'streaming' : 'waiting'
  if (notes.enhanced != null) return 'saved'
  if (notes.status === 'failed') return 'failed'
  if (notes.status === 'empty') return 'empty'
  if (notes.status === 'stopped') return 'stopped'
  return 'saved'
}
