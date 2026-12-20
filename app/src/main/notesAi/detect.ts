import { existsSync, readdirSync } from 'node:fs'
import { posix, win32 } from 'node:path'
import { serverModels } from './server'

/**
 * Which other AIs this computer has for notes: Claude Code and Codex when installed, Ollama and LM Studio while
 * running. Cheap: a few file checks and two quick local requests. A Mac app starts with only the system folders on
 * its PATH, so the places installers use are looked in too.
 */

type Places = { platform: NodeJS.Platform; env: NodeJS.ProcessEnv; home: string
  /** false (test mode): only the PATH given, never the person's home folder */
  common?: boolean
  /** node versions nvm installed (read from ~/.nvm when left out) */
  nodeVersions?: string[] }

const envOf = (env: NodeJS.ProcessEnv, key: string) => env[Object.keys(env).find((k) => k.toUpperCase() === key) ?? key]

/** folders to look in, the PATH first */
export function cliPlaces(o: Places): string[] {
  const windows = o.platform === 'win32'
  const p = windows ? win32 : posix
  const path = (envOf(o.env, 'PATH') ?? '').split(windows ? ';' : ':').filter(Boolean)
  if (o.common === false) return path
  const h = (...parts: string[]) => p.join(o.home, ...parts)
  const nvm = h('.nvm', 'versions', 'node')
  let versions = o.nodeVersions
  if (!versions) try { versions = readdirSync(nvm) } catch { versions = [] }
  const appData = envOf(o.env, 'APPDATA'), local = envOf(o.env, 'LOCALAPPDATA')
  const common = windows
    ? [...(appData ? [p.join(appData, 'npm')] : []), h('.local', 'bin'), ...(local ? [p.join(local, 'Volta', 'bin'), p.join(local, 'pnpm')] : []), h('.bun', 'bin')]
    : [h('.local', 'bin'), h('.claude', 'local'), '/opt/homebrew/bin', '/usr/local/bin', h('.npm-global', 'bin'), h('.volta', 'bin'), h('.bun', 'bin'),
      h(o.platform === 'darwin' ? 'Library/pnpm' : '.local/share/pnpm'), ...versions.map((v) => p.join(nvm, v, 'bin'))]
  return [...new Set([...path, ...common])]
}

export function findCli(name: 'claude' | 'codex', o: Places & { exists?: (path: string) => boolean }): string | undefined {
  const exists = o.exists ?? existsSync
  const p = o.platform === 'win32' ? win32 : posix
  const files = o.platform === 'win32' ? [`${name}.exe`, `${name}.cmd`] : [name]
  for (const dir of cliPlaces(o)) for (const f of files) if (exists(p.join(dir, f))) return p.join(dir, f)
  return undefined
}

export type Found = { claude?: string; codex?: string; ollama?: string[]; lmstudio?: string[] }

export async function detectNotesAi(o: { cli: (name: 'claude' | 'codex') => string | undefined; servers: Partial<Record<'ollama' | 'lmstudio', string>> }): Promise<Found> {
  const found: Found = {}
  for (const name of ['claude', 'codex'] as const) { const file = o.cli(name); if (file) found[name] = file }
  await Promise.all((['ollama', 'lmstudio'] as const).map(async (kind) => {
    const url = o.servers[kind]
    const models = url && await serverModels(url, { name: kind, timeoutMs: 1000 }).catch(() => undefined)
    if (models) found[kind] = models
  }))
  return found
}
