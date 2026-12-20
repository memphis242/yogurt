import { app, BrowserWindow, nativeImage, nativeTheme, type NativeImage } from 'electron'
import { join } from 'node:path'
import { linuxIconTheme } from './linuxIconTheme'
import type { AppIcon } from '../shared/appIcon'

/** One owner for the icon picked in Settings: the Dock on a Mac, every window on Windows and Linux.
 *  The returned update takes `true` to draw the Dock icon again when the choice has not changed. */
export function hookAppIcon(d: { show: boolean; appIcon?(): AppIcon; os?: string }) {
  const os = d.os ?? process.platform
  if (!d.show || !['darwin', 'win32', 'linux'].includes(os)) return () => {}
  let dockImage: string | null = null
  let linuxDark: boolean | undefined
  const windowImages = new WeakMap<BrowserWindow, string>()
  const images = new Map<string, NativeImage>()
  const image = (name: string) => {
    const cached = images.get(name)
    if (cached) return cached
    const file = app.isPackaged ? join(process.resourcesPath, `${name}.png`) : join(__dirname, '../../resources', `${name}.png`)
    const icon = nativeImage.createFromPath(file)
    if (icon.isEmpty()) throw new Error(`App icon could not be loaded: ${file}`)
    images.set(name, icon)
    return icon
  }
  const update = (again = false) => {
    const choice = d.appIcon?.() ?? 'dynamic'
    try {
      if (os === 'darwin') {
        if (!app.dock) return
        const name = choice === 'dynamic' ? null : `app-icons/${choice}`
        if (name === dockImage && (!again || name === null)) return
        // Electron's native implementation accepts null to restore NSApp's bundle icon.
        if (name === null) (app.dock.setIcon as (image: NativeImage | null) => void)(null)
        else app.dock.setIcon(image(name))
        dockImage = name
      } else {
        const dark = os === 'win32' ? nativeTheme.shouldUseDarkColorsForSystemIntegratedUI : linuxDark ?? nativeTheme.shouldUseDarkColors
        const name = `app-icons/${choice === 'dynamic' ? dark ? 'dynamic-dark' : 'dynamic-light' : choice}`
        for (const window of BrowserWindow.getAllWindows()) {
          if (window.isDestroyed() || windowImages.get(window) === name) continue
          try { window.setIcon(image(name)); windowImages.set(window, name) }
          catch (error) { console.error('Window icon update failed', error) }
        }
      }
    } catch (error) { console.error('App icon update failed', error) }
  }
  nativeTheme.on('updated', () => update())
  if (os !== 'darwin') app.on('browser-window-created', () => update())
  if (os === 'linux') {
    const stop = linuxIconTheme(dark => { linuxDark = dark; update() })
    app.once('will-quit', stop)
  }
  update()
  return update
}
