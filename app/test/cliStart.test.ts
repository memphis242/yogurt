import { afterEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chooseLaunch, startAndConnect, validLaunch } from '../src/cli/appStart'
import { CliError } from '../src/cli/errors'
import { APP_LAUNCH_FILE, HEADLESS_ARG } from '../src/shared/appLaunch'
import { CLI_ARG } from '../src/main/startReason'
import { markWindowless, recordLaunch, waitForWindowless, windowlessPid } from '../src/main/cli/launch'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const profile = () => { const dir = mkdtempSync(join(tmpdir(), 'yogurt-start-')); dirs.push(dir); return dir }
const executable = (dir: string, name: string) => { const path = join(dir, name); writeFileSync(path, ''); chmodSync(path, 0o700); return path }
const absent = () => new CliError('Absent listener', 4)
const client = () => ({ hello: { protocol: 1, version: 'test', pid: 123, quiet: true }, close: vi.fn(), request: vi.fn() })

describe('finding Yogurt', () => {
  it('chooses the environment, the saved launch, then the checkout', () => {
    const dir = profile(), envProgram = executable(dir, 'Yogurt.AppImage'), recorded = executable(dir, 'electron'), main = executable(dir, 'index.js')
    const checkout = { program: process.execPath, args: [main] }
    recordLaunch({ profile: dir, executable: recorded, packaged: false, appPath: main })
    expect(chooseLaunch(dir, { YOGURT_APP: envProgram }, checkout)).toEqual({ program: envProgram, args: [] })
    expect(chooseLaunch(dir, {}, checkout)).toEqual({ program: recorded, args: [main] })
    rmSync(recorded)
    expect(chooseLaunch(dir, {}, checkout)).toEqual(checkout)
    expect(() => chooseLaunch(dir, {})).toThrowError(expect.objectContaining({ status: 4 }))
    expect(() => chooseLaunch(dir, { YOGURT_APP: join(dir, 'missing') }, checkout)).toThrowError(expect.objectContaining({ status: 4 }))
  })
  it('rejects malformed records and switches masquerading as app paths', () => {
    const dir = profile()
    for (const value of ['{', '{"program":1,"args":[]}', JSON.stringify({ program: process.execPath, args: ['--inspect'] }), JSON.stringify({ program: process.execPath, args: [], extra: 'x' })]) {
      writeFileSync(join(dir, APP_LAUNCH_FILE), value)
      expect(() => chooseLaunch(dir, {})).toThrowError(expect.objectContaining({ status: 4 }))
    }
    expect(validLaunch({ program: process.execPath, args: [] })).toBe(true)
  })
})

describe('start and connect', () => {
  function rig() {
    let time = 0
    const app = client(), connect = vi.fn(async () => { throw absent() }), spawn = vi.fn(() => ({ ended: () => false, failed: () => false }))
    const choose = vi.fn(() => ({ program: '/Yogurt', args: [] })), notice = vi.fn(), pause = vi.fn(async (ms: number) => { time += ms })
    return { app, connect, spawn, choose, notice, pause, now: () => time, profile: profile(), platform: 'linux', timeoutMs: 500, env: { YOGURT_FAKE: '1' } }
  }
  it('uses an answering app without starting it', async () => {
    const r = rig()
    expect(await startAndConnect({ ...r, connect: async () => r.app })).toBe(r.app)
    expect(r.spawn).not.toHaveBeenCalled()
    expect(r.choose).not.toHaveBeenCalled()
  })
  it('starts once, carries the profile and environment, and waits for hello', async () => {
    const r = rig()
    const connect = vi.fn().mockRejectedValueOnce(absent()).mockRejectedValueOnce(absent()).mockResolvedValue(r.app)
    expect(await startAndConnect({ ...r, connect })).toBe(r.app)
    expect(r.spawn).toHaveBeenCalledOnce()
    expect(r.spawn).toHaveBeenCalledWith({ program: '/Yogurt', args: [] }, ['--hidden', CLI_ARG, HEADLESS_ARG], { YOGURT_FAKE: '1', YOGURT_USER_DATA: r.profile })
    expect(r.pause).toHaveBeenCalledOnce()
  })
  it('fails when startup ends or times out, with the profile log available to the caller', async () => {
    const r = rig()
    for (const ended of [true, false]) {
      const error = await startAndConnect({ ...r, spawn: () => ({ ended: () => ended, failed: () => true }) }).catch(error => error)
      expect(error).toBeInstanceOf(CliError)
      expect(error.status).toBe(4)
      expect(error.message).toContain(join(r.profile, 'logs', 'main.log'))
    }
  })
  it('allows a competing launch to exit while the lock holder starts', async () => {
    const r = rig(), connect = vi.fn().mockRejectedValueOnce(absent()).mockRejectedValueOnce(absent()).mockResolvedValue(r.app)
    expect(await startAndConnect({ ...r, connect, spawn: () => ({ ended: () => true, failed: () => false }), serving: () => true })).toBe(r.app)
  })
  it('treats a socket file without a listener as absent and starts Yogurt', async () => {
    const r = rig()
    writeFileSync(join(r.profile, 'cli.sock'), 'dead socket')
    const connect = vi.fn().mockImplementationOnce(async () => {
      const { AppClient } = await import('../src/cli/appClient')
      return AppClient.connect(r.profile)
    }).mockResolvedValue(r.app)
    expect(await startAndConnect({ ...r, connect })).toBe(r.app)
    expect(r.spawn).toHaveBeenCalledOnce()
  })
})

it('ignores stale markers, removes only its own marker, and bounds the handoff wait', async () => {
  const dir = profile(), clean = markWindowless(dir, 123)
  expect(windowlessPid(dir, () => false)).toBeUndefined()
  expect(windowlessPid(dir, () => true)).toBe(123)
  markWindowless(dir, 456); clean()
  expect(windowlessPid(dir, () => true)).toBe(456)
  let time = 0
  const clock = { now: () => time, pause: async (ms: number) => { time += ms }, timeoutMs: 300 }
  expect(await waitForWindowless(456, { ...clock, alive: () => time < 200 })).toBe(true)
  expect(await waitForWindowless(456, { ...clock, alive: () => true })).toBe(false)
})
