import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore, type Store } from '../src/main/store'
import { hookFolders } from '../src/main/foldersIpc'

const handlers = new Map<string, (...args: unknown[]) => unknown>()
vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler) } }))
const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!({}, ...args)

let dir: string, store: Store
const changed = vi.fn()
beforeEach(() => {
  handlers.clear(); changed.mockReset()
  dir = mkdtempSync(join(tmpdir(), 'yogurt-folders-ipc-'))
  store = openStore(join(dir, 'yogurt.db'))
  hookFolders({ store, changed })
})
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })

describe('folders IPC', () => {
  it('lists all eligible meetings newest first and adds a selection once, preserving other folders', () => {
    const dest = store.createFolder('Reviews'), other = store.createFolder('Planning')
    const ids = Array.from({ length: 201 }, (_, i) => store.createMeeting({ title: i === 0 ? 'A'.repeat(200) : 'Review', startedAt: i, endedAt: i, eventId: null, app: null, attendees: [], state: 'done' }).id)
    store.trashMeeting(ids[200])
    store.addToFolder(other.id, ids[0])
    expect(store.folderMeetingIds(dest.id)).toHaveLength(0)
    expect(call('folders:add-many', dest.id, [ids[1]])).toBe(true)
    expect(store.folderMeetingIds(dest.id)).toHaveLength(1)
    const choices = call('folders:meeting-choices', dest.id) as { id: string; title: string; inFolder: boolean }[]
    expect(choices.map(row => row.id)).toEqual(ids.slice(0, 200).reverse())
    expect(choices.at(-1)).toMatchObject({ title: 'A'.repeat(200), inFolder: false })
    expect(choices.at(-2)?.inFolder).toBe(true)
    for (const stale of [ids[200], 'missing', '../bad']) {
      expect(call('folders:add-many', dest.id, [ids[0], stale])).toBe(false)
      expect(store.folderMeetingIds(dest.id)).toEqual([ids[1]])
    }
    store.saveFolderSuggestion(ids[2], { folderId: dest.id, confidence: 1 }, 'folders-v1')
    const write = store.addToFolder.bind(store)
    const add = vi.spyOn(store, 'addToFolder').mockImplementationOnce(write)
    add.mockImplementationOnce(() => { throw new Error('write failed') })
    expect(() => call('folders:add-many', dest.id, [ids[2], ids[0]])).toThrow('write failed')
    add.mockRestore()
    expect(store.folderMeetingIds(dest.id)).toEqual([ids[1]])
    expect(store.folderSuggestion(ids[2]).state).toBe('pending')
    expect(call('folders:add-many', dest.id, [...ids.slice(0, 200), ids[0]])).toBe(true)
    expect(changed).toHaveBeenCalledTimes(2)
    expect(store.folderMeetingIds(dest.id)).toHaveLength(200)
    expect(store.folderMeetingIds(other.id)).toEqual([ids[0]])
  })
  it('never returns a pending suggestion for a meeting in any folder', async () => {
    const suggested = store.createFolder('Customers'), other = store.createFolder('Planning')
    const m = store.createMeeting({ title: 'Kickoff', startedAt: 1, endedAt: 2, eventId: null, app: null, attendees: [], state: 'done' })
    store.saveFolderSuggestion(m.id, { folderId: suggested.id, confidence: 0.9 }, 'folders-v1')
    // A legacy or imported pending record must still respect existing membership.
    store.db.prepare('INSERT INTO folder_meetings (folder_id, meeting_id, added_at) VALUES (?, ?, ?)').run(other.id, m.id, 1)
    expect(store.folderSuggestion(m.id).state).toBe('pending')
    expect(await call('folders:suggestion', m.id)).toBeNull()
  })
  it('exposes pending suggestions without filing, and accepts or dismisses them permanently', async () => {
    const f = store.createFolder('Customers')
    for (const action of ['accept', 'dismiss']) {
      const m = store.createMeeting({ title: 'Kickoff', startedAt: 1, endedAt: 2, eventId: null, app: null, attendees: [], state: 'done' })
      store.saveFolderSuggestion(m.id, { folderId: f.id, confidence: 0.9 }, 'folders-v1')
      expect(await call('folders:suggestion', m.id)).toMatchObject({ id: f.id })
      expect(await call('folders:of', m.id)).toEqual([])
      if (action === 'accept') {
        await call('folders:add', f.id, m.id)
        expect(store.folderSuggestion(m.id).state).toBe('accepted')
        await call('folders:remove', f.id, m.id)
      } else {
        await call('folders:dismiss-suggestion', m.id)
        expect(store.folderSuggestion(m.id).state).toBe('dismissed')
      }
      store.saveFolderSuggestion(m.id, { folderId: f.id, confidence: 1 }, 'folders-v2')
      expect(await call('folders:suggestion', m.id)).toBeNull()
      expect(await call('folders:of', m.id)).toEqual([])
    }
  })
  it('accepts only a complete valid reorder and broadcasts it once', async () => {
    const a = store.createFolder('Alpha'), b = store.createFolder('Beta')
    for (const value of [null, 'bad', [a.id], [a.id, a.id], [b.id, 123], [b.id, 'missing']]) {
      expect(await call('folders:reorder', value)).toBe(false)
    }
    expect(changed).not.toHaveBeenCalled()
    expect(await call('folders:reorder', [b.id, a.id])).toBe(true)
    expect(store.folders().map(f => f.id)).toEqual([b.id, a.id])
    expect(changed).toHaveBeenCalledTimes(1)
  })
  it('creates, files, renames and deletes, telling the windows each time', async () => {
    const m = store.createMeeting({ title: 'Kickoff', startedAt: 1, endedAt: 2, eventId: null, app: null, attendees: [], state: 'done' })
    const s = await call('folders:create', 'Acme') as { id: string }
    await call('folders:add', s.id, m.id)
    expect(await call('folders:of', m.id)).toMatchObject([{ name: 'Acme', count: 1 }])
    await call('folders:rename', s.id, 'Acme Inc')
    expect(await call('folders:list')).toMatchObject([{ name: 'Acme Inc' }])
    await call('folders:remove', s.id, m.id)
    await call('folders:delete', s.id)
    expect(await call('folders:list')).toEqual([])
    expect(changed).toHaveBeenCalledTimes(5)
  })
  it('accepts only curated appearance choices, including on creation', async () => {
    const a = await call('folders:create', 'Design', { icon: 'palette', color: 'violet', id: '../override', name: 'Wrong', count: 999 }) as { id: string }
    expect(a.id).not.toBe('../override')
    expect(store.folder(a.id)).toMatchObject({ name: 'Design', count: 0, icon: 'palette', color: 'violet' })
    expect(await call('folders:appearance', a.id, { icon: 'rocket', color: 'blue' })).toBe(true)
    for (const invalid of [null, {}, { icon: '<svg>', color: 'blue' }, { icon: 'star', color: 'url(evil)' }, { icon: 2, color: 'blue' }]) {
      expect(await call('folders:appearance', a.id, invalid)).toBe(false)
      expect(await call('folders:create', 'Bad', invalid)).toBeUndefined()
    }
    expect(await call('folders:appearance', 'missing', { icon: 'star', color: 'blue' })).toBe(false)
    expect(store.folders()).toHaveLength(1)
    expect(store.folder(a.id)).toMatchObject({ icon: 'rocket', color: 'blue' })
    expect(changed).toHaveBeenCalledTimes(2)
  })
  it('ignores what a page should never send: odd ids, blank names, meetings or folders that are not here', async () => {
    expect(await call('folders:create', '   ')).toBeUndefined()
    expect(await call('folders:create', 42)).toBeUndefined()
    const s = await call('folders:create', 'Acme') as { id: string }
    await call('folders:add', s.id, 'no-such-meeting')
    await call('folders:add', '../x', 'y')
    await call('folders:rename', s.id, { name: 'x' })
    expect(await call('folders:list')).toMatchObject([{ name: 'Acme', count: 0 }])
    expect(await call('folders:of', null)).toEqual([])
    expect(changed).toHaveBeenCalledTimes(1)
  })
})

describe('nested folders over IPC', () => {
  it('makes a folder inside another and moves folders, refusing loops and folders that are not there', () => {
    const work = store.createFolder('Work')
    const acme = call('folders:create', 'Acme', undefined, work.id) as { id: string; parentId?: string }
    expect(acme.parentId).toBe(work.id)
    expect(call('folders:create', 'Nowhere', undefined, 'missing')).toBeUndefined()
    changed.mockReset()
    expect(call('folders:move', work.id, acme.id)).toBe(false)
    expect(call('folders:move', acme.id, 'missing')).toBe(false)
    expect(changed).not.toHaveBeenCalled()
    expect(call('folders:move', acme.id, null)).toBe(true)
    expect(store.folder(acme.id)?.parentId).toBeUndefined()
    expect(changed).toHaveBeenCalledTimes(1)
  })
  it('offers a new folder the notes model proposed, until a folder takes its name or the one it goes in is gone', () => {
    const work = store.createFolder('Work')
    const m = store.createMeeting({ title: 'Interview', startedAt: 1, endedAt: 2, eventId: null, app: null, attendees: [], state: 'done' })
    store.saveFolderSuggestion(m.id, { folderId: null, confidence: 0.95, proposal: { name: 'Hiring', parentId: work.id } }, 'v')
    expect(call('folders:suggestion', m.id)).toMatchObject({ id: '', name: 'Hiring', parentId: work.id, proposed: true })
    const made = store.createFolder('hiring')
    expect(call('folders:suggestion', m.id)).toBeNull()
    store.deleteFolder(made.id); store.deleteFolder(work.id)
    expect(call('folders:suggestion', m.id)).toBeNull()
  })
})
