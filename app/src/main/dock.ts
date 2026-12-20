import { app, type BrowserWindow } from 'electron'

/** the last choice asked for here; unset until the saved one is applied at launch */
let wanted: boolean | undefined

/** Keep the saved Dock choice even while a window is open. */
export function setDockVisible(on: boolean, window?: BrowserWindow, os = process.platform) {
  if (os !== 'darwin' || !app.dock) return
  wanted = on
  if (app.dock.isVisible() === on) return
  const focused = window && !window.isDestroyed() && window.isFocused()
  // dock.hide() ignores rapid changes after dock.show(); policy changes have no such timer.
  app.setActivationPolicy(on ? 'regular' : 'accessory')
  if (focused) { window.show(); app.focus({ steal: true }); window.focus() }
}

/** how often one launch puts the icon away again before it leaves it and says so */
const RETRIES = 5

/**
 * Menu bar only is a standing choice. The system can bring the Dock icon back by itself while the app runs. When
 * that is noticed the log says after what, and the icon is hidden again, a few times at most per launch. It has come
 * back with no window of the app opening or taking focus, so a slow timer looks too.
 */
export function keepDockHidden(os = process.platform, everyMs = 5000) {
  if (os !== 'darwin' || !app.dock) return
  let times = 0
  const check = (after: string, window?: BrowserWindow) => {
    if (wanted !== false || !app.dock?.isVisible()) return
    times++
    if (times > RETRIES) {
      if (times === RETRIES + 1) console.warn('DOCK', `shown again after=${after}; left shown after ${RETRIES} tries`)
      return
    }
    console.info('DOCK', `shown again after=${after} with Menu bar only chosen; hiding it`)
    setDockVisible(false, window, os)
  }
  app.on('browser-window-created', (_e, window) => check('window-created', window))
  app.on('browser-window-focus', (_e, window) => check('window-focus', window))
  app.on('browser-window-blur', (_e, window) => check('window-blur', window))
  app.on('did-become-active', () => check('app-active'))
  setInterval(() => check('timer'), everyMs).unref?.()
}
