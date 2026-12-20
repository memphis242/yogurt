import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

export type NotificationSettings = { authorization: number; alerts: number; style: number }
let bridge: { settings(request: boolean): Promise<NotificationSettings>; preventActivation(handle: Buffer): boolean; stationary(handle: Buffer, pinned: boolean): boolean } | undefined
/** A subprocess would query its own notification identity, so this must run inside the app. */
export function macNotificationSettings(request: boolean): Promise<NotificationSettings> {
  return load().settings(request)
}

function load() {
  if (!bridge) {
    const candidates = [process.resourcesPath && join(process.resourcesPath, 'bin/yogurt-notifications.node'),
      join(__dirname, '../../resources/bin/yogurt-notifications.node'), join(__dirname, '../../../resources/bin/yogurt-notifications.node')].filter((s): s is string => !!s)
    const path = candidates.find(existsSync)
    if (!path) throw new Error('Notification permission bridge is missing; rebuild the Mac helpers')
    bridge = createRequire(import.meta.url)(path)
  }
  return bridge!
}

/**
 * A Mac: a click on this floating panel never makes Yogurt the active app, so the person's app keeps the keyboard and
 * macOS never jumps to the desktop holding the main window. Call it before the window first shows.
 */
export function preventPanelActivation(w: { getNativeWindowHandle(): Buffer }) {
  if (process.platform !== 'darwin') return
  try { if (!load().preventActivation(w.getNativeWindowHandle())) console.warn('WINDOW', 'this macOS cannot keep a pill from activating Yogurt') }
  catch (err) { console.warn('WINDOW', `could not keep a pill from activating Yogurt: ${err}`) }
}

/** Pinned windows (the notch) stay put through Mission Control and desktop swipes; others behave as floating utilities. */
export function keepPanelStill(w: { getNativeWindowHandle(): Buffer }, pinned: boolean) {
  if (process.platform !== 'darwin') return
  try { load().stationary(w.getNativeWindowHandle(), pinned) }
  catch (err) { console.warn('WINDOW', `could not set how the panel moves between desktops: ${err}`) }
}
