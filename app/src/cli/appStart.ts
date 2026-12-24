import { spawn } from 'node:child_process'
import { accessSync, constants, readFileSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { APP_LAUNCH_FILE, HEADLESS_ARG, type AppLaunch } from '../shared/appLaunch'
import { CLI_ARG } from '../main/startReason'
import { windowlessPid } from '../main/cli/launch'
import { AppClient } from './appClient'
import { CliError } from './errors'

declare const __YOGURT_CHECKOUT_LAUNCH__: AppLaunch | undefined
const usable = (file: string, executable = false): boolean => {
  try { accessSync(file, executable && process.platform !== 'win32' ? constants.X_OK : constants.F_OK); return statSync(file).isFile() }
  catch { return false }
}
const pathString = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length < 32_768 && !value.includes('\0') && isAbsolute(value)

/** A launch record is data, never shell text or arbitrary Electron switches. */
export function validLaunch(value: unknown): value is AppLaunch {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return Object.keys(record).every(k => k === 'program' || k === 'args') && pathString(record.program) && Array.isArray(record.args) && record.args.length <= 1 && record.args.every(pathString)
}
export function chooseLaunch(profile: string, env: NodeJS.ProcessEnv, checkout?: AppLaunch): AppLaunch {
  if (env.YOGURT_APP) {
    const name = env.YOGURT_APP
    const candidates = isAbsolute(name) || /[/\\]/.test(name) ? [resolve(name)] : (env.PATH ?? '').split(delimiter).map(dir => resolve(dir, name))
    const program = candidates.find(path => usable(path, true))
    if (!program) throw new CliError('YOGURT_APP must name an executable Yogurt program or AppImage. Check its path and permissions.', 4)
    return { program, args: [] }
  }
  try {
    const file = join(profile, APP_LAUNCH_FILE)
    if (statSync(file).size > 65_536) throw new Error('Launch record is too large')
    const record: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (validLaunch(record) && usable(record.program, true) && record.args.every(path => { try { return statSync(path).isFile() || statSync(path).isDirectory() } catch { return false } })) return record
  } catch { /* A stale or damaged record can use this command's checkout instead. */ }
  if (checkout && validLaunch(checkout) && usable(checkout.program, true) && checkout.args.length === 1 && usable(checkout.args[0])) return checkout
  throw new CliError('Cannot find Yogurt to start it. Open Yogurt once on this computer, or set YOGURT_APP to its executable or AppImage.', 4)
}

export type StartedApp = { ended(): boolean; failed(): boolean }
export function spawnApp(launch: AppLaunch, args: string[], env: NodeJS.ProcessEnv): StartedApp {
  const child = spawn(launch.program, [...launch.args, ...args], { env, detached: true, stdio: 'ignore' })
  let ended = false, failed = false
  child.once('error', () => { ended = failed = true })
  child.once('exit', (code, signal) => { ended = true; failed = code !== 0 || signal !== null })
  child.unref()
  return { ended: () => ended, failed: () => failed }
}

type Connection = Pick<AppClient, 'hello' | 'request' | 'close'>
type StartOptions = {
  profile: string; env?: NodeJS.ProcessEnv; platform?: string; signal?: AbortSignal; notice(text: string): void
  connect?: () => Promise<Connection>; choose?: () => AppLaunch; spawn?: typeof spawnApp
  now?: () => number; pause?: (ms: number) => Promise<void>; timeoutMs?: number; serving?: () => boolean
}
/** Probe hello, start once if absent, then tolerate the socket appearing before startup is finished. */
export async function startAndConnect(o: StartOptions): Promise<Connection> {
  const env = o.env ?? process.env, platform = o.platform ?? process.platform
  const connect = o.connect ?? (() => AppClient.connect(o.profile, { signal: o.signal, timeoutMs: 1000 }))
  const now = o.now ?? Date.now, pause = o.pause ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
  const checkAbort = () => { if (o.signal?.aborted) throw new CliError('Interrupted.', 130) }
  checkAbort()
  try { return await connect() } catch (error) { if (!(error instanceof CliError) || error.status !== 4) throw error }
  checkAbort()
  const launch = o.choose?.() ?? chooseLaunch(o.profile, env, typeof __YOGURT_CHECKOUT_LAUNCH__ === 'undefined' ? undefined : __YOGURT_CHECKOUT_LAUNCH__)
  o.notice('Starting Yogurt without a window.\n')
  const args = ['--hidden', CLI_ARG, ...(platform === 'linux' ? [HEADLESS_ARG] : [])]
  const log = join(o.profile, 'logs', 'main.log')
  const failed = (why: string) => new CliError(`Yogurt ${why}. See ${log}. Open Yogurt on this computer to check its setup, then try again.`, 4)
  let child: StartedApp
  try { child = (o.spawn ?? spawnApp)(launch, args, { ...env, YOGURT_USER_DATA: o.profile }) }
  catch { throw failed('could not start') }
  const end = now() + (o.timeoutMs ?? 60_000)
  while (now() < end) {
    checkAbort()
    try { return await connect() }
    catch (error) { if (!(error instanceof CliError) || ![4, 5].includes(error.status)) throw error }
    // A second launch can exit successfully while the lock holder is still opening its sockets.
    if (child.ended() && (child.failed() || platform === 'linux' && !(o.serving?.() ?? !!windowlessPid(o.profile)))) throw failed('stopped before it was ready')
    await pause(100)
  }
  throw failed('did not become ready within a minute')
}
