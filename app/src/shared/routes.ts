import { BETA_FEATURES } from './beta'
const allSections = ['general', 'notifications', 'recording', 'dictionary', 'dictation', 'models', 'connections', 'import', 'storage', 'beta'] as const
export type SettingsSection = typeof allSections[number]
/** Beta shows only while it has something to try (shared/beta.ts) */
export const settingsSections: readonly SettingsSection[] = allSections.filter((id) => id !== 'beta' || BETA_FEATURES.length > 0)
export const settingsDetails = {
  dictionary: ['recording', 'dictation'],
  'app-behavior': ['general'], updates: ['general'], 'keyboard-shortcuts': ['general'],
  'recording-options': ['recording'], language: ['recording'], 'summary-options': ['recording'],
  'dictation-options': ['dictation'],
  calendars: ['connections'], 'ai-apps': ['connections'], phone: ['connections'], team: ['connections'],
  backup: ['storage'],
} as const satisfies Record<string, readonly SettingsSection[]>
export type SettingsDetail = keyof typeof settingsDetails
export const settingsDetailRoute = (section: SettingsSection, detail: SettingsDetail) => `/settings/${section}/${detail}`
export function settingsDetail(focus = ''): SettingsDetail | undefined {
  const parts = focus.split('/')
  const [section, detail] = parts
  return parts.length === 2 && detail && Object.hasOwn(settingsDetails, detail) && (settingsDetails[detail as SettingsDetail] as readonly string[]).includes(section) ? detail as SettingsDetail : undefined
}
/** Settings addresses open a dialog; the renderer keeps its current page and history. */
export const settingsRoute = (section: SettingsSection) => section === 'general' ? '/settings' : '/settings/' + section
export const isSettingsRoute = (route: string) => route === '/settings' || route.startsWith('/settings/')

/** The renderer can navigate only within this workspace. */
export const isAppRoute = (route: unknown): route is string => typeof route === 'string' &&
  (['', '/meetings', '/search', '/chat', '/trash', '/shared-links', '/settings', '/settings/import', '/settings/calendar', '/settings/recordings', '/settings/notes-model', '/settings/dictation/dictation-history'].includes(route) || settingsSections.some(section => settingsRoute(section) === route) || (route.startsWith('/settings/') && !!settingsDetail(route.slice('/settings/'.length))) ||
    /^\/(?:note|chat|folder|team-live)\/[\w-]+$/.test(route) || route === '/team-live')
