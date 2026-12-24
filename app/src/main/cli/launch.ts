import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { APP_LAUNCH_FILE, WINDOWLESS_MARKER } from '../../shared/appLaunch'
import { writeWhole } from '../mcp/paths'

export function recordLaunch(o: { profile: string; executable: string; appImage?: string; packaged: boolean; appPath: string }) {
  writeWhole(join(o.profile, APP_LAUNCH_FILE), JSON.stringify({ program: o.appImage || o.executable, args: o.packaged ? [] : [o.appPath] }))
}

export function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH' }
}

export function windowlessPid(profile: string, living = alive): number | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(join(profile, WINDOWLESS_MARKER), 'utf8'))
    if (!value || typeof value !== 'object' || !('pid' in value)) return
    const pid = value.pid
    if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && pid <= 2_147_483_647 && living(pid)) return pid
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('APP invalid windowless marker', error) }
}

export function markWindowless(profile: string, pid: number): () => void {
  const file = join(profile, WINDOWLESS_MARKER)
  writeWhole(file, JSON.stringify({ pid }))
  return () => { try { if (windowlessPid(profile, () => true) === pid) rmSync(file, { force: true }) } catch (error) { console.error('APP could not remove windowless marker', error) } }
}

/** Wait for the process itself: it removes its marker before releasing Electron's lock. */
export async function waitForWindowless(pid: number, o = { alive, now: Date.now, pause: (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)), timeoutMs: 30_000 }): Promise<boolean> {
  const end = o.now() + o.timeoutMs
  while (o.alive(pid)) {
    if (o.now() >= end) return false
    await o.pause(100)
  }
  return true
}
