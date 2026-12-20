import { beforeEach, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'

const native = vi.hoisted(() => ({
  visible: false,
  on: new Map<string, (...args: unknown[]) => void>(),
  app: { dock: { isVisible: vi.fn((): boolean => native.visible) }, setActivationPolicy: vi.fn((policy: string) => { native.visible = policy === 'regular' }), focus: vi.fn(), on: vi.fn((name: string, fn: (...args: unknown[]) => void) => { native.on.set(name, fn) }) },
}))
vi.mock('electron', () => ({ app: native.app }))
import { keepDockHidden, setDockVisible } from '../src/main/dock'

const window = () => ({ isDestroyed: vi.fn(() => false), isFocused: vi.fn(() => true), show: vi.fn(), focus: vi.fn() })
const apply = (on: boolean, win?: ReturnType<typeof window>, os: NodeJS.Platform = 'darwin') => setDockVisible(on, win as unknown as BrowserWindow, os)
beforeEach(() => { vi.clearAllMocks(); native.visible = false })

it('leaves default startup alone and applies the saved Dock-off choice without taking focus', () => {
  native.visible = true
  apply(true)
  expect(native.app.setActivationPolicy).not.toHaveBeenCalled()
  apply(false)
  expect(native.app.setActivationPolicy).toHaveBeenCalledExactlyOnceWith('accessory')
  expect(native.app.focus).not.toHaveBeenCalled()
})

it('applies rapid changes using the native state, without a cached state or a hide timer', () => {
  for (const on of [true, false, true, true, false]) apply(on)
  expect(native.app.setActivationPolicy.mock.calls).toEqual([['regular'], ['accessory'], ['regular'], ['accessory']])
  expect(native.visible).toBe(false)
  native.visible = true
  apply(false)
  expect(native.app.setActivationPolicy).toHaveBeenCalledTimes(5)
})

it('keeps the focused Settings window usable when the policy changes', () => {
  const win = window()
  apply(true, win)
  expect(native.app.focus).toHaveBeenCalledExactlyOnceWith({ steal: true })
  expect(win.focus).toHaveBeenCalledOnce()
  expect(win.show).toHaveBeenCalledOnce()
  expect(native.app.setActivationPolicy.mock.invocationCallOrder[0]).toBeLessThan(win.show.mock.invocationCallOrder[0])
  expect(win.show.mock.invocationCallOrder[0]).toBeLessThan(native.app.focus.mock.invocationCallOrder[0])
  expect(native.app.focus.mock.invocationCallOrder[0]).toBeLessThan(win.focus.mock.invocationCallOrder[0])
})

it('never focuses a background or destroyed window, or touches other platforms', () => {
  const win = window()
  win.isFocused.mockReturnValue(false)
  apply(true, win)
  win.isDestroyed.mockReturnValue(true)
  apply(false, win)
  expect(native.app.focus).not.toHaveBeenCalled()
  expect(win.focus).not.toHaveBeenCalled()
  expect(win.show).not.toHaveBeenCalled()
  for (const os of ['win32', 'linux'] as const) apply(true, win, os)
  expect(native.app.setActivationPolicy).toHaveBeenCalledTimes(2)
})

it('hides the Dock again when the system brings it back with Menu bar only chosen, and says after what', () => {
  const info = vi.spyOn(console, 'info').mockImplementation(() => {})
  native.visible = true
  apply(false)
  keepDockHidden('darwin')
  native.app.setActivationPolicy.mockClear()
  native.on.get('browser-window-focus')!({}, window())
  expect(native.app.setActivationPolicy).not.toHaveBeenCalled()
  native.visible = true
  const win = window()
  native.on.get('browser-window-focus')!({}, win)
  expect(native.app.setActivationPolicy).toHaveBeenCalledExactlyOnceWith('accessory')
  expect(native.visible).toBe(false)
  expect(win.focus).toHaveBeenCalledOnce()
  expect(info).toHaveBeenCalledExactlyOnceWith('DOCK', expect.stringContaining('after=window-focus'))
  info.mockRestore()
})

it('leaves a Dock that was chosen alone, and stops hiding one that keeps coming back', () => {
  const info = vi.spyOn(console, 'info').mockImplementation(() => {}), warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  native.visible = true
  apply(true)
  keepDockHidden('darwin')
  native.on.get('did-become-active')!()
  expect(native.app.setActivationPolicy).not.toHaveBeenCalled()
  apply(false)
  native.app.setActivationPolicy.mockClear()
  for (let i = 0; i < 8; i++) { native.visible = true; native.on.get('did-become-active')!() }
  expect(native.app.setActivationPolicy).toHaveBeenCalledTimes(5)
  expect(native.visible).toBe(true)
  expect(warn).toHaveBeenCalledExactlyOnceWith('DOCK', expect.stringContaining('left shown'))
  info.mockRestore(); warn.mockRestore()
})

it('does nothing off the Mac', () => {
  keepDockHidden('win32')
  expect(native.app.on).not.toHaveBeenCalled()
})

it('notices a Dock icon that came back with no window event', () => {
  vi.useFakeTimers()
  const info = vi.spyOn(console, 'info').mockImplementation(() => {})
  native.visible = true
  apply(false)
  keepDockHidden('darwin', 1000)
  native.app.setActivationPolicy.mockClear()
  vi.advanceTimersByTime(3000)
  expect(native.app.setActivationPolicy).not.toHaveBeenCalled()
  native.visible = true
  vi.advanceTimersByTime(1000)
  expect(native.app.setActivationPolicy).toHaveBeenCalledExactlyOnceWith('accessory')
  expect(info).toHaveBeenCalledExactlyOnceWith('DOCK', expect.stringContaining('after=timer'))
  info.mockRestore(); vi.useRealTimers()
})
