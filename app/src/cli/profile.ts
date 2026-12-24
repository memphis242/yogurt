import { homedir } from 'node:os'
import { join, posix, resolve, win32 } from 'node:path'
import { existsSync } from 'node:fs'
import { modelsFolderFor } from '../main/paths'
import { Store } from '../main/store'
import { CliError, libraryError } from './errors'

export function profileFolder(platform: string, env: NodeJS.ProcessEnv, home: string): string {
  if (env.YOGURT_USER_DATA) return env.YOGURT_USER_DATA
  switch (platform) {
    case 'darwin': return posix.join(home, 'Library', 'Application Support', 'Yogurt')
    case 'win32': return win32.join(env.APPDATA || win32.join(home, 'AppData', 'Roaming'), 'Yogurt')
    default: return posix.join(env.XDG_CONFIG_HOME || posix.join(home, '.config'), 'Yogurt')
  }
}
export const resolveProfile = (profile?: string) => resolve(profile || profileFolder(process.platform, process.env, homedir()))
export const resolveModels = (profile: string) => modelsFolderFor(profile, process.env)
export function openLibrary(profile: string): Store {
  const file = join(profile, 'yogurt.db')
  if (!existsSync(file)) throw new CliError(`No library at ${file}. Open Yogurt once, or use --profile <dir> or YOGURT_USER_DATA to choose your library.`)
  let store: Store | undefined
  try {
    store = new Store(file, { readOnly: true })
    store.db.prepare('SELECT m.trashed_at, m.started_at, n.enhanced, c.kind, c.vector_model FROM meetings m LEFT JOIN notes n ON n.meeting_id = m.id LEFT JOIN library_chunks c ON c.meeting_id = m.id LIMIT 0').all()
    return store
  } catch (error) { store?.close(); throw libraryError(error) }
}
