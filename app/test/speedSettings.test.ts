import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const handlers = vi.hoisted(() => new Map<string, (...args: any[]) => any>())
vi.mock('electron', () => ({ app: { getPreferredSystemLanguages: () => ['en-US'] }, ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn) }, BrowserWindow: {}, nativeTheme: {} }))

import { hookPreferences } from '../src/main/preferences'
import { loadSettings, modelKeepSetting, readAheadSetting, updateSettings, voicesWaitSetting } from '../src/main/settings'
import { readsAheadBy } from '../src/main/notes/readAhead'
import { createQueue } from '../src/main/notes/queue'
import { keepMs } from '../src/shared/speed'

const dirs: string[] = []
afterEach(() => { dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })); handlers.clear(); vi.useRealTimers() })
const GB = 2 ** 30

describe('Settings → Speed', () => {
  it('defaults (Automatic, 2 minutes, 10 minutes), only the offered values kept, and a default leaves settings.json clean', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yogurt-speed-')); dirs.push(dir)
    const file = join(dir, 'settings.json')
    hookPreferences({ setShowNextMeeting: vi.fn(), file, permissions: {} as Parameters<typeof hookPreferences>[0]['permissions'], ask: false, setLogin() {}, loginOn: () => false, macName: () => '', relaunch: () => false, setTrayVisible() {}, setDockVisible() {} })
    const get = () => handlers.get('settings:get')!()
    const set = (channel: string, value: unknown) => handlers.get(channel)!(null, value)
    expect(get()).toMatchObject({ readAhead: 'auto', voicesWaitMs: 120_000, notesModelKeep: 600_000 })
    set('settings:read-ahead', 'on'); set('settings:voices-wait', 0); set('settings:model-keep', 'quit')
    expect(get()).toMatchObject({ readAhead: 'on', voicesWaitMs: 0, notesModelKeep: 'quit' })
    for (const bad of [null, 'yes', 1, 45_000, -1, 'forever', {}, Infinity]) { set('settings:read-ahead', bad); set('settings:voices-wait', bad); set('settings:model-keep', bad) }
    expect(get()).toMatchObject({ readAhead: 'on', voicesWaitMs: 0, notesModelKeep: 'quit' })
    set('settings:read-ahead', 'off'); set('settings:voices-wait', 30_000); set('settings:model-keep', 3_600_000)
    expect(get()).toMatchObject({ readAhead: 'off', voicesWaitMs: 30_000, notesModelKeep: 3_600_000 })
    set('settings:read-ahead', 'auto'); set('settings:voices-wait', 120_000); set('settings:model-keep', 600_000)
    expect(loadSettings(file)).toEqual({})
    updateSettings(file, { readAhead: 'maybe' as never, voicesWaitMs: 7, notesModelKeep: 5 })
    const s = loadSettings(file)
    expect([readAheadSetting(s), voicesWaitSetting(s), modelKeepSetting(s)]).toEqual(['auto', 120_000, 600_000])
  })
  it('reading ahead: Automatic keeps the rule (Macs with 32 GB and up), On allows it on Linux and Windows, Off never', () => {
    expect(readsAheadBy('auto', 64 * GB, 'linux')).toBe(false)
    expect(readsAheadBy('auto', 64 * GB, 'darwin')).toBe(true)
    expect(readsAheadBy('on', 64 * GB, 'linux')).toBe(true)
    expect(readsAheadBy('on', 16 * GB, 'win32')).toBe(true)
    expect(readsAheadBy('off', 64 * GB, 'darwin')).toBe(false)
  })
  it('the notes model stays as long as the setting says, read when the queue goes idle, and until quit means never let go', async () => {
    vi.useFakeTimers()
    let keep = keepMs(3_600_000)
    const idle = vi.fn()
    const q = createQueue({ recording: () => false, smallMac: false, onIdle: idle, idleMs: () => keep })
    await q.enqueue(async () => {}, 'enhance')
    await vi.advanceTimersByTimeAsync(59 * 60_000)
    expect(idle).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(idle).toHaveBeenCalledOnce()
    keep = keepMs('quit')
    await q.enqueue(async () => {}, 'enhance')
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000)
    expect(idle).toHaveBeenCalledOnce()
  })
})
