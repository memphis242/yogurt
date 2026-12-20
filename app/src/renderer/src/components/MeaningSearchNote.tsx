import { useEffect, useState } from 'react'
import type { MeaningSearchStatus } from '../../../shared/types'
import { t } from '../../../shared/i18n'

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
    case 'failed':
      return <p data-testid="meaning-note" role="status" className={`text-xs text-muted ${className}`}
        title={t('{error} - details are in the log at {path}', { error: status.error, path: status.logPath })}>
        {t('Searching by words only - search by meaning failed')}</p>
  }
}
