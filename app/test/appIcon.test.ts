import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { APP_ICON_ALTERNATES, type AppIcon } from '../src/shared/appIcon'

const state = vi.hoisted(() => ({
  theme: { themeSource: 'system', shouldUseDarkColors: false, systemDark: false }, appearance: () => {}, created: () => {}, linuxTheme: (_dark: boolean) => {}, windows: [] as any[],
  app: { isPackaged: false, dock: { setIcon: vi.fn() }, on: (name: string, fn: () => void) => { if (name === 'browser-window-created') state.created = fn }, once: vi.fn() },
  createImage: vi.fn((path: string) => ({ path, isEmpty: (): boolean => false })),
}))
vi.mock('electron', () => ({ app: state.app, BrowserWindow: { getAllWindows: () => state.windows }, nativeImage: { createFromPath: state.createImage }, nativeTheme: { get themeSource() { return state.theme.themeSource }, get shouldUseDarkColors() { return state.theme.shouldUseDarkColors }, get shouldUseDarkColorsForSystemIntegratedUI() { return state.theme.systemDark }, on: (_name: string, fn: () => void) => { state.appearance = fn } } }))
vi.mock('../src/main/linuxIconTheme', () => ({ linuxIconTheme: (fn: (dark: boolean) => void) => { state.linuxTheme = fn; return vi.fn() } }))
import { hookAppIcon } from '../src/main/appIcon'

const window = () => ({ setIcon: vi.fn(), isDestroyed: vi.fn(() => false) })
const basename = (path: string) => path.split(/[\\/]/).at(-1)
const lastIcon = () => basename(state.app.dock.setIcon.mock.lastCall![0].path)
beforeEach(() => {
  vi.clearAllMocks()
  state.app.isPackaged = false
  state.theme = { themeSource: 'system', shouldUseDarkColors: false, systemDark: false }; state.windows = []
  state.appearance = () => {}; state.created = () => {}; state.linuxTheme = () => {}
})
afterEach(() => { vi.restoreAllMocks() })

it('applies the saved alternate to the Dock on launch and does not redraw it without a change', () => {
  const update = hookAppIcon({ os: 'darwin', show: true, appIcon: () => 'sprout' })
  expect(lastIcon()).toBe('sprout.png')
  update()
  expect(state.app.dock.setIcon).toHaveBeenCalledOnce()
})

it('draws the picked icon again when asked, for a Dock tile that has just come back', () => {
  const update = hookAppIcon({ os: 'darwin', show: true, appIcon: () => 'sprout' })
  update(true)
  expect(state.app.dock.setIcon).toHaveBeenCalledTimes(2)
  expect(lastIcon()).toBe('sprout.png')
})

it('leaves the bundle icon alone when asked to draw again with no icon picked', () => {
  const update = hookAppIcon({ os: 'darwin', show: true, appIcon: () => 'dynamic' })
  update(true)
  expect(state.app.dock.setIcon).not.toHaveBeenCalled()
})

it('uses the packaged assets for the Dock icon', () => {
  const previous = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
  Object.defineProperty(process, 'resourcesPath', { value: '/yogurt/Resources', configurable: true })
  try {
    state.app.isPackaged = true
    hookAppIcon({ os: 'darwin', show: true, appIcon: () => 'sprout' })
    expect(state.createImage).toHaveBeenLastCalledWith(expect.stringMatching(/Resources[\\/]app-icons[\\/]sprout\.png$/))
  } finally {
    if (previous) Object.defineProperty(process, 'resourcesPath', previous)
    else Reflect.deleteProperty(process, 'resourcesPath')
  }
})

it.each(['darwin', 'win32', 'linux'])('does not touch native icons in background mode on %s', os => {
  const win = window()
  state.windows = [win]
  hookAppIcon({ os, show: false, appIcon: () => 'sprout' })()
  state.appearance(); state.created(); state.linuxTheme(true)
  expect(state.createImage).not.toHaveBeenCalled()
  expect(win.setIcon).not.toHaveBeenCalled()
  expect(state.app.dock.setIcon).not.toHaveBeenCalled()
})

it('reports an unreadable icon without throwing, then retries the update', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  state.createImage.mockReturnValueOnce({ path: 'missing', isEmpty: () => true })
  let update!: () => void
  expect(() => { update = hookAppIcon({ os: 'darwin', show: true, appIcon: () => 'sprout' }) }).not.toThrow()
  expect(console.error).toHaveBeenCalledWith('App icon update failed', expect.any(Error))
  expect(state.app.dock.setIcon).not.toHaveBeenCalled()
  update()
  expect(state.app.dock.setIcon).toHaveBeenCalledOnce()
})

it('retries a rejected Dock update without caching the failed state', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  state.app.dock.setIcon.mockImplementationOnce(() => { throw new Error('Dock unavailable') })
  let update!: () => void
  expect(() => { update = hookAppIcon({ os: 'darwin', show: true, appIcon: () => 'sprout' }) }).not.toThrow()
  update()
  expect(state.app.dock.setIcon).toHaveBeenCalledTimes(2)
})

it('leaves Dynamic to macOS through appearance changes', () => {
  const update = hookAppIcon({ os: 'darwin', show: true })
  state.theme.shouldUseDarkColors = true; state.appearance(); update()
  expect(state.app.dock.setIcon).not.toHaveBeenCalled()
  expect(state.createImage).not.toHaveBeenCalled()
})

it.each(Object.keys(APP_ICON_ALTERNATES) as Exclude<AppIcon, 'dynamic'>[])('keeps %s on the Dock through appearance changes', icon => {
  hookAppIcon({ os: 'darwin', show: true, appIcon: () => icon })
  expect(lastIcon()).toBe(`${icon}.png`)
  state.theme.shouldUseDarkColors = true; state.appearance()
  expect(state.app.dock.setIcon).toHaveBeenCalledOnce()
})

it('applies a new Dock selection immediately and resets the bundle icon when changing back to Dynamic', () => {
  let icon: AppIcon = 'sprout'
  const update = hookAppIcon({ os: 'darwin', show: true, appIcon: () => icon })
  expect(lastIcon()).toBe('sprout.png')
  icon = 'ribbon'; update()
  expect(lastIcon()).toBe('ribbon.png')
  icon = 'dynamic'; state.theme.shouldUseDarkColors = true; update()
  expect(state.app.dock.setIcon).toHaveBeenLastCalledWith(null)
  expect(state.app.dock.setIcon).toHaveBeenCalledTimes(3)
})

it.each(['win32', 'linux'])('sets every %s window, including future ones, and follows system theme independently of the app', os => {
  const first = window(), second = window(), closed = window(); closed.isDestroyed.mockReturnValue(true)
  state.windows = [first, second, closed]
  let choice: AppIcon = 'dynamic'
  const update = hookAppIcon({ os, show: true, appIcon: () => choice })
  for (const win of [first, second]) expect(basename(win.setIcon.mock.lastCall![0].path)).toBe('dynamic-light.png')
  expect(closed.setIcon).not.toHaveBeenCalled()
  state.theme.themeSource = 'light'; state.theme.shouldUseDarkColors = false; state.theme.systemDark = true
  if (os === 'linux') state.linuxTheme(true); else state.appearance()
  for (const win of [first, second]) expect(basename(win.setIcon.mock.lastCall![0].path)).toBe('dynamic-dark.png')
  const later = window(); state.windows.push(later); state.created()
  expect(basename(later.setIcon.mock.lastCall![0].path)).toBe('dynamic-dark.png')
  choice = 'frost'; update()
  for (const win of [first, second, later]) expect(basename(win.setIcon.mock.lastCall![0].path)).toBe('frost.png')
  update()
  expect(first.setIcon).toHaveBeenCalledTimes(3); expect(later.setIcon).toHaveBeenCalledTimes(2)
  expect(state.app.dock.setIcon).not.toHaveBeenCalled()
})

it('keeps updating other windows when one window rejects its icon', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const first = window(), second = window()
  first.setIcon.mockImplementationOnce(() => { throw Error('window closed') })
  state.windows = [first, second]
  const update = hookAppIcon({ os: 'win32', show: true })
  expect(second.setIcon).toHaveBeenCalledOnce()
  update()
  expect(first.setIcon).toHaveBeenCalledTimes(2); expect(second.setIcon).toHaveBeenCalledOnce()
})
