import { useEffect, useId, useState } from 'react'
import type { MeaningSearchStatus } from '../../../shared/types'
import { t } from '../../../shared/i18n'
import { ChevronDown } from './Icons'

/** how often the status is read again while the search model or the meeting index is still being prepared */
const REFRESH_MS = 3000

/**
 * Whether search by meaning is available. Reads the status when `active` turns on and whenever `trigger` changes
 * (a search ran), and keeps reading while it is still being prepared, so the note clears by itself once it is ready.
 */
export function useMeaningStatus(active: boolean, trigger: unknown): MeaningSearchStatus | undefined {
  const [status, setStatus] = useState<MeaningSearchStatus>()
  const waiting = active && (status?.state === 'no-model' || status?.state === 'indexing')
  useEffect(() => {
    if (!active) return
    let live = true
    const read = () => { void window.yogurt.search.meaningStatus().then(s => { if (live) setStatus(s) }, () => { /* the note is optional; search itself reports its own failures */ }) }
    read()
    const timer = waiting ? setInterval(read, REFRESH_MS) : undefined
    return () => { live = false; if (timer) clearInterval(timer) }
  }, [active, trigger, waiting])
  return active ? status : undefined
}

/** A quiet line saying results are matched by words only, and why. Nothing is shown when search by meaning works or is off. */
export function MeaningSearchNote({ status, className = '' }: { status: MeaningSearchStatus | undefined; className?: string }) {
  if (!status) return null
  switch (status.state) {
    case 'ready':
    case 'off':
      return null
    case 'no-model':
      return <p data-testid="meaning-note" role="status" className={`text-xs text-muted ${className}`}>{t('Searching by words only - the search model is still downloading')}</p>
    case 'indexing':
      return <p data-testid="meaning-note" role="status" className={`text-xs text-muted ${className}`}>
        {t('Searching by words only in some meetings - reading meetings for search ({done} of {total})', { done: status.done, total: status.total })}</p>
    case 'slow':
      return <p data-testid="meaning-note" role="status" className={`text-xs text-muted ${className}`}>{t('Searching by words only - search by meaning took too long')}</p>
    case 'failed':
      return <FailedNote status={status} className={className} />
  }
}

/** The failure line, with the error and the log path one deliberate step away behind a keyboard-reachable disclosure. */
function FailedNote({ status, className }: { status: Extract<MeaningSearchStatus, { state: 'failed' }>; className: string }) {
  const [open, setOpen] = useState(false)
  const detailId = useId()
  return <div data-testid="meaning-note" className={`text-xs text-muted ${className}`}>
    <p role="status" className="flex flex-wrap items-center gap-x-2">
      <span>{t('Searching by words only - search by meaning failed')}</span>
      <button type="button" data-testid="meaning-note-details" aria-expanded={open} aria-controls={detailId} onClick={() => setOpen(o => !o)}
        className="inline-flex items-center gap-1 rounded underline underline-offset-2 hover:text-ink">
        {t('Details')}<ChevronDown size={12} aria-hidden="true" className={open ? 'rotate-180' : undefined} />
      </button>
    </p>
    {open && <p id={detailId} data-testid="meaning-note-detail" className="mt-1 select-text break-words">
      {t('{error} - details are in the log at {path}', { error: status.error, path: status.logPath })}</p>}
  </div>
}
