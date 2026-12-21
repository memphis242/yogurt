import { clipboard, ipcMain, safeStorage, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { isId, text } from './ipcArgs'
import { isFake, isPreview } from './paths'
import { loadSettings, updateSettings } from './settings'
import { createTeam } from './team'
import { t } from '../shared/i18n'
import type { Store } from './store'

/** Settings → Team and a note's Share menu. The access key goes one way: typed in, sealed, never sent back to a window. */
export function hookTeam(d: { store: Store; settingsFile: string; window(): BrowserWindow | undefined; busy(id: string): boolean; trash(id: string): void
  changed(what: 'meetings' | 'folders', id?: string): void }) {
  const send = (channel: string, ...args: unknown[]) => { const win = d.window(); if (win && !win.isDestroyed()) win.webContents.send(channel, ...args) }
  // No keychain, no key kept: a preview, or a Linux desktop whose only store is a plain file, can't connect.
  const ready = () => { if (isPreview() || !safeStorage.isEncryptionAvailable() || (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) throw new Error('no keychain') }
  const team = createTeam({ store: d.store, busy: d.busy, trash: d.trash,
    settings: () => loadSettings(d.settingsFile).team,
    save: (next) => { updateSettings(d.settingsFile, { team: next }) },
    // the tests' profile holds made-up meetings and a made-up key, on machines with no keychain to ask
    secrets: isFake() && !isPreview()
      ? { seal: (plain) => Buffer.from(plain).toString('base64'), open: (sealed) => Buffer.from(sealed, 'base64').toString() }
      : { seal: (plain) => { ready(); return safeStorage.encryptString(plain).toString('base64') }, open: (sealed) => { ready(); return safeStorage.decryptString(Buffer.from(sealed, 'base64')) } },
    changed: (what, id) => { if (what === 'state') send('team:state', team.state()); else { d.changed(what, id); send('team:meetings') } },
    copyTitle: (title) => t('{title} (copy)', { title }),
    log: (line) => console.info(line) })
  const trusted = (event: IpcMainInvokeEvent) => {
    const win = d.window()
    if (!win || win.isDestroyed() || event.sender !== win.webContents || event.senderFrame !== event.sender.mainFrame) throw new Error('Team sharing unavailable')
  }
  ipcMain.handle('team:state', (event) => { trusted(event); return team.state() })
  ipcMain.handle('team:connect', (event, url: unknown, key: unknown) => { trusted(event); return team.connect(text(url, 2000) ?? '', text(key, 200) ?? '') })
  ipcMain.handle('team:disconnect', (event) => { trusted(event); return team.disconnect() })
  ipcMain.handle('team:options', (event, o: unknown) => {
    trusted(event)
    const x = (o && typeof o === 'object' ? o : {}) as { auto?: unknown; live?: unknown }
    return team.setOptions({ ...(typeof x.auto === 'boolean' ? { auto: x.auto } : {}), ...(typeof x.live === 'boolean' ? { live: x.live } : {}) })
  })
  ipcMain.handle('team:sync', async (event) => { trusted(event); await team.tick(true); return team.state() })
  for (const method of ['meeting', 'share', 'unshare'] as const) ipcMain.handle(`team:${method}`, (event, id: unknown) => {
    trusted(event)
    if (!isId(id)) throw new Error('Invalid meeting')
    return team[method](id)
  })
  ipcMain.handle('team:copy-live', (event, id: unknown): boolean => {
    trusted(event)
    const link = isId(id) ? team.meeting(id).liveLink : undefined
    if (link) clipboard.writeText(link)
    return !!link
  })
  ipcMain.handle('team:live-list', (event) => { trusted(event); return team.liveList() })
  // one transcript watched at a time per meeting; each change goes to the window that asked
  const watching = new Map<string, () => void>()
  ipcMain.handle('team:watch', (event, id: unknown) => {
    trusted(event)
    if (!isId(id)) throw new Error('Invalid meeting')
    watching.get(id)?.()
    const sender = event.sender
    watching.set(id, team.watch(id, (e) => { if (!sender.isDestroyed()) sender.send('team:live-event', id, e) }))
    sender.once('destroyed', () => { watching.get(id)?.(); watching.delete(id) })
  })
  ipcMain.handle('team:unwatch', (event, id: unknown) => { trusted(event); if (isId(id)) { watching.get(id)?.(); watching.delete(id) } })
  ipcMain.handle('team:save-copy', (event, id: unknown) => { trusted(event); return isId(id) ? team.saveCopy(id) ?? null : null })
  ipcMain.handle('team:save-live-copy', (event, id: unknown) => { trusted(event); return isId(id) ? team.saveLiveCopy(id) ?? null : null })
  // the server's own page listing what is live; only ever the address saved in Settings
  ipcMain.handle('team:open-live', async (event) => { trusted(event); const url = team.state().url; if (url) await shell.openExternal(`${url}/live`) })
  const timer = setInterval(() => { team.tick().catch((e) => console.error('team: a round failed', e)) }, 1000)
  timer.unref()
  return { stop: () => clearInterval(timer), meetingStarted: team.meetingStarted, liveSegment: team.liveSegment, livePartial: team.livePartial, liveRefresh: team.liveRefresh, liveEnd: team.liveEnd }
}
