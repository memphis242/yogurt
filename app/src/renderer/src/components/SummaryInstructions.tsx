import { useEffect, useRef, useState } from 'react'
import { t } from '../../../shared/i18n'
import { SUMMARY_INSTRUCTIONS_MAX } from '../../../shared/summaryInstructions'
import { LoadingContent } from './LoadingContent'
import { SettingsInfo, SettingsLabel } from './SettingsKit'

/** Settings → Summary options: standing instructions for every summary, saved when the field is left */
export function SummaryInstructions() {
  const [text, setText] = useState<string>()
  const saved = useRef('')
  useEffect(() => { void window.yogurt.settings.get().then((s) => { saved.current = s.summaryInstructions; setText(s.summaryInstructions) }) }, [])
  const save = () => {
    if (text === undefined || text.trim() === saved.current) return
    void window.yogurt.settings.setSummaryInstructions(text).then((kept) => {
      if (kept === undefined) return
      saved.current = kept
      setText((now) => (now?.trim() === kept ? kept : now))
    })
  }
  return (
    <LoadingContent pending={text === undefined}><div className="settings-row settings-row-stacked">
      <div className="settings-row-copy">
        <SettingsLabel htmlFor="settings-summary-instructions" className="settings-label">{t('Summary instructions')}</SettingsLabel>
        <SettingsInfo id="settings-summary-instructions-description">{t('Used for every summary. A note you add when regenerating one takes precedence.')}</SettingsInfo>
      </div>
      <textarea id="settings-summary-instructions" data-testid="settings-summary-instructions" aria-describedby="settings-summary-instructions-description"
        className="settings-instructions-field" rows={5} maxLength={SUMMARY_INSTRUCTIONS_MAX} disabled={text === undefined} value={text ?? ''}
        placeholder={t('For example: Focus on decisions, risks and open questions. Keep it short.')}
        onChange={(e) => setText(e.target.value)} onBlur={save} />
    </div></LoadingContent>
  )
}
