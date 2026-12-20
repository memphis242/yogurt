import { settingsDetail, settingsSections, type SettingsSection } from '../../shared/routes'
import { t } from '../../shared/i18n'
import { BETA_FEATURES } from '../../shared/beta'
import { AiChip, AudioLines, Bell, BookA, Download, FlaskConical, Link, Mic, SlidersHorizontal, Upload } from './components/Icons'

// synonyms: headings and labels already on each page, so search finds a section by what's in it ('Granola' is never translated)
export const sections = {
  general: { label: () => t('General'), icon: SlidersHorizontal, synonyms: () => [t('App language'), t('Your name'), t('Updates')] },
  notifications: { label: () => t('Notifications'), icon: Bell, synonyms: () => [t('Meeting reminders')] },
  recording: { label: () => t('Recording & notes'), icon: AudioLines, synonyms: () => [t('Microphone'), t('Language'), t('Tell speakers apart')] },
  dictionary: { label: () => t('Dictionary'), icon: BookA, synonyms: () => [t('Words'), t('Replacements'), t('Custom words'), t('Heard as'), t('Write as')] },
  dictation: { label: () => t('Dictation'), icon: Mic, synonyms: () => [t('Shortcut'), t('Type with your voice'), t('Recent dictations')] },
  connections: { label: () => t('Permissions & connections'), icon: Link, synonyms: () => [t('Microphone'), t('Call audio'), t('Names from your calls'), t('Calendars'), t('AI apps'), 'iPhone'] },
  import: { label: () => t('Import'), icon: Upload, synonyms: () => ['Granola', t('Account'), 'CSV', t('API key')] },
  // the AIs by name too, so searching for one finds where to pick it ('Claude Code' and the rest are never translated)
  models: { label: () => t('Models'), icon: AiChip, synonyms: () => [t('AI model'), 'Claude Code', 'Codex', 'Ollama', 'LM Studio'] },
  storage: { label: () => t('Storage & backup'), icon: Download, synonyms: () => [t('Backup')] },
  // things still being worked on, each a switch (shared/beta.ts)
  beta: { label: () => t('Beta'), icon: FlaskConical, synonyms: () => BETA_FEATURES.map(f => t(f.title)) },
}

export const settingsGroups: { label(): string; sections: SettingsSection[] }[] = [
  { label: () => 'Yogurt', sections: ['general', 'notifications', 'beta'] },
  { label: () => t('Recording'), sections: ['recording', 'dictionary', 'dictation', 'models'] },
  { label: () => t('Workspace'), sections: ['connections', 'import', 'storage'] },
]

export function sectionFor(focus?: string): SettingsSection {
  if (focus === 'dictation/dictation-history') return 'dictation'
  if (settingsDetail(focus) === 'dictionary') return 'dictionary'
  if (settingsDetail(focus)) return focus!.split('/')[0] as SettingsSection
  if (focus === 'calendar') return 'connections'
  if (focus === 'recordings') return 'storage'
  // where Models used to be, so an old link still lands on it
  if (focus === 'storage/models') return 'models'
  if (focus === 'notes-model') return 'recording'
  return settingsSections.find(id => id === focus) ?? 'general'
}

export function detailFor(focus?: string) {
  if (focus === 'calendar') return 'calendars'
  if (focus === 'notes-model') return 'summary-options'
  const detail = settingsDetail(focus)
  return detail && !['dictionary', 'app-behavior', 'recording-options', 'phone'].includes(detail) ? detail : undefined
}
