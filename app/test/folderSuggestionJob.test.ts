import { afterEach, expect, it, vi } from 'vitest'
import { openStore } from '../src/main/store'
import { createQueue } from '../src/main/notes/queue'
import { createFolderSuggestions } from '../src/main/folderSuggestions'

const stores: ReturnType<typeof openStore>[] = []
afterEach(() => { stores.splice(0).forEach(s => s.close()) })
function setup() {
  const store = openStore(':memory:'); stores.push(store)
  const m = store.createMeeting({ title: 'Kickoff', startedAt: 1, endedAt: 2, eventId: null, app: null, attendees: [], state: 'done' })
  store.setNotes(m.id, { enhanced: '## Launch\nWe agreed to ship on Monday.' })
  const f = store.createFolder('Customers')
  const chat = vi.fn(async () => JSON.stringify({ folder: f.name, confidence: 0.9 }))
  const queue = createQueue({ recording: () => false, smallMac: false })
  const jobs = createFolderSuggestions({ store, queue, model: { llm: async () => ({ contextSize: 8192, count: async () => [100], chat }) }, changed: vi.fn() })
  const settled = () => vi.waitFor(() => expect(queue.busy()).toBe(false))
  return { store, m, f, chat, jobs, settled }
}
it('keeps the pick pending until confirmation, and never suggests again after the person takes it out', async () => {
  const { store, m, f, chat, jobs, settled } = setup()
  jobs.schedule(m.id); jobs.schedule(m.id); await settled()
  expect(store.foldersOf(m.id)).toEqual([])
  expect(store.folderSuggestion(m.id)).toMatchObject({ state: 'pending', folderId: f.id, confidence: 0.9 })
  jobs.refresh(); await settled(); expect(chat).toHaveBeenCalledTimes(1)
  store.addToFolder(f.id, m.id)
  expect(store.foldersOf(m.id).map(x => x.id)).toEqual([f.id])
  expect(store.folderSuggestion(m.id).state).toBe('accepted')
  store.removeFromFolder(f.id, m.id); store.createFolder('Other'); jobs.refresh(); await settled()
  expect(chat).toHaveBeenCalledTimes(1); expect(store.foldersOf(m.id)).toEqual([])
})
it('leaves an unsure pick unfiled', async () => {
  const { store, m, f, chat, jobs, settled } = setup()
  chat.mockResolvedValue(JSON.stringify({ folder: f.name, confidence: 0.5 }))
  jobs.schedule(m.id); await settled()
  expect(store.foldersOf(m.id)).toEqual([])
})
it('a dismissed proposal stays dismissed after folders change', async () => {
  const { store, m, f, jobs, settled, chat } = setup()
  jobs.schedule(m.id); await settled()
  store.dismissFolderSuggestion(m.id)
  store.saveFolderSuggestion(m.id, { folderId: f.id, confidence: 1 }, 'new')
  store.renameFolder(f.id, 'Clients'); jobs.refresh(); await settled()
  expect(store.folderSuggestion(m.id).state).toBe('dismissed'); expect(chat).toHaveBeenCalledTimes(1); expect(store.foldersOf(m.id)).toEqual([])
})
it('never suggests for a meeting filed or dismissed before inference, even after removing its folder', async () => {
  for (const action of ['file', 'dismiss']) {
    const { store, m, f, chat, jobs, settled } = setup()
    if (action === 'file') { store.addToFolder(f.id, m.id); store.removeFromFolder(f.id, m.id) }
    else store.dismissFolderSuggestion(m.id)
    store.renameFolder(f.id, 'Clients'); jobs.refresh(); await settled()
    expect(chat).not.toHaveBeenCalled()
    expect(store.folderSuggestion(m.id).state).toBe('dismissed')
  }
})
it('waits for a summary before making a suggestion', async () => {
  const { store, m, chat, jobs, settled } = setup()
  store.setNotes(m.id, { enhanced: null })
  jobs.schedule(m.id); await settled(); expect(chat).not.toHaveBeenCalled()
  store.setNotes(m.id, { enhanced: 'The launch is ready.' })
  jobs.schedule(m.id); await settled(); expect(chat).toHaveBeenCalledTimes(1)
  expect(store.folderSuggestion(m.id).state).toBe('pending')
})
it('none is not retried on reopen, but a changed folder set permits one new attempt', async () => {
  const { store, m, f, chat, jobs, settled } = setup()
  chat.mockResolvedValue('{"folder":null,"confidence":0.1}')
  jobs.schedule(m.id); await settled(); jobs.refresh(); await settled()
  expect(chat).toHaveBeenCalledTimes(1)
  store.renameFolder(f.id, 'Clients'); jobs.refresh(); await settled()
  expect(chat).toHaveBeenCalledTimes(2)
})
it('at launch, a meeting already tried with these folders is not looked at again', async () => {
  const { store, m, chat, jobs, settled } = setup()
  chat.mockResolvedValue('{"folder":null,"confidence":0.1}')
  jobs.schedule(m.id); await settled()
  const look = vi.spyOn(store, 'meeting')
  jobs.refresh(); await settled()
  expect(look).not.toHaveBeenCalled()
})
it('does not save a result if the person files or trashes the meeting during inference', async () => {
  for (const action of ['file', 'trash']) {
    const { store, m, f, chat, jobs, settled } = setup()
    chat.mockImplementation(async () => {
      if (action === 'file') store.addToFolder(f.id, m.id); else store.trashMeeting(m.id)
      return JSON.stringify({ folder: f.name, confidence: 1 })
    })
    jobs.schedule(m.id); await settled()
    expect(store.folderSuggestion(m.id).state).toBe(action === 'file' ? 'dismissed' : null)
  }
})
it('separate folder jobs wait during recording and yield to questions and read-ahead', async () => {
  let recording = true
  const queue = createQueue({ recording: () => recording, smallMac: false })
  const log: string[] = []
  const a = queue.enqueue(async () => { log.push('folder-a') }, 'folder', 'a')
  const b = queue.enqueue(async () => { log.push('folder-b') }, 'folder', 'b')
  expect(log).toEqual([])
  const c = queue.enqueue(async () => { log.push('chat') }, 'chat')
  const r = queue.enqueue(async () => { log.push('read') }, 'readahead')
  recording = false; queue.recordingChanged()
  await Promise.all([a, b, c, r])
  expect(log).toEqual(['chat', 'read', 'folder-a', 'folder-b'])
})
it('interrupts a running suggestion for recording, then retries after recording ends', async () => {
  let recording = false, tries = 0
  const queue = createQueue({ recording: () => recording, smallMac: false })
  const done = queue.enqueue(signal => {
    tries++
    return tries === 1 ? new Promise<void>(resolve => signal.addEventListener('abort', () => resolve())) : Promise.resolve()
  }, 'folder', 'a')
  recording = true; queue.recordingChanged()
  await Promise.resolve(); await Promise.resolve()
  expect(tries).toBe(1)
  recording = false; queue.recordingChanged(); await done
  expect(tries).toBe(2)
})
it('names nested folders by their path and files into the one picked', async () => {
  const { store, m, f, chat, jobs, settled } = setup()
  const acme = store.createFolder('Acme', undefined, undefined, f.id)
  chat.mockResolvedValue(JSON.stringify({ folder: 'Customers / Acme', confidence: 0.9, new: null }))
  jobs.schedule(m.id); await settled()
  expect((chat.mock.calls[0] as unknown[])[0]).toContain('Customers / Acme')
  expect(store.folderSuggestion(m.id)).toMatchObject({ state: 'pending', folderId: acme.id })
})
it('keeps a new folder the notes model proposes when no folder fits', async () => {
  const { store, m, chat, jobs, settled } = setup()
  chat.mockResolvedValue(JSON.stringify({ folder: null, confidence: 0.95, new: 'Launches' }))
  jobs.schedule(m.id); await settled()
  expect(store.folderSuggestion(m.id)).toMatchObject({ state: 'pending', folderId: null, proposal: { name: 'Launches', parentId: null } })
})
it('drops a pick the meetings nearest by meaning do not back, and keeps one they do', async () => {
  for (const near of ['elsewhere', 'inside', 'nothing'] as const) {
    const store = openStore(':memory:'); stores.push(store)
    const m = store.createMeeting({ title: 'Kickoff', startedAt: 1, endedAt: 2, eventId: null, app: null, attendees: [], state: 'done' })
    store.setNotes(m.id, { enhanced: 'We agreed to ship on Monday.' })
    const f = store.createFolder('Customers'), other = store.createFolder('Other')
    const filed = store.createMeeting({ title: 'Earlier', startedAt: 0, endedAt: 1, eventId: null, app: null, attendees: [], state: 'done' })
    store.addToFolder(near === 'inside' ? f.id : other.id, filed.id)
    const chat = vi.fn(async () => JSON.stringify({ folder: 'Customers', confidence: 0.9 }))
    const nearest = vi.fn(async (_text: string, skip: string) => { expect(skip).toBe(m.id); return near === 'nothing' ? [] : [filed.id] })
    const queue = createQueue({ recording: () => false, smallMac: false })
    const jobs = createFolderSuggestions({ store, queue, model: { llm: async () => ({ contextSize: 8192, count: async () => [100], chat }) }, changed: vi.fn(), nearest })
    jobs.schedule(m.id); await vi.waitFor(() => expect(queue.busy()).toBe(false))
    expect(nearest).toHaveBeenCalledTimes(1)
    expect(store.folderSuggestion(m.id).folderId).toBe(near === 'elsewhere' ? null : f.id)
  }
})
