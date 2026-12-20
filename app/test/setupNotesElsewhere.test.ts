import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Catalog, Hardware } from '@yogurt/picker'
import bundled from '../../catalog/catalog.json'
import { SetupController, type SetupDeps } from '../src/main/setup'
import { fakeDownloadDeps } from '../src/main/fake'
import type { DownloadDeps } from '../src/main/downloader'

// Another AI writes the notes (Settings → Models): this computer's notes models go, and come back when it is chosen again
const catalog = bundled as unknown as Catalog
const m1max: Hardware = { os: 'darwin', arch: 'arm64', cpuModel: 'Apple M1 Max', totalRamGB: 32, freeDiskGB: 500, gpu: { kind: 'unified', name: 'Apple M1 Max', vramGB: 24 } }
const name = (url: string) => decodeURIComponent(new URL(url).pathname.split('/').pop()!)
const starterUrl = catalog.models.find((m) => m.starter)!.builds[0].url
const bigUrl = catalog.models.find((m) => m.id === 'gemma-4-26b-a4b')!.builds[0].url

const roots: string[] = []
afterEach(() => roots.splice(0).forEach((r) => rmSync(r, { recursive: true, force: true })))
function setup(o: { elsewhere?: () => boolean; hold?: (url: string) => boolean; root?: string } = {}) {
  const root = o.root ?? mkdtempSync(join(tmpdir(), 'yogurt-setup-'))
  roots.push(root)
  const asked: string[] = [], held: Array<() => void> = []
  const inner = fakeDownloadDeps({ stepMs: 0 })
  const download: DownloadDeps['download'] = async (url, dir, file, onProgress, signal) => {
    asked.push(url)
    if (o.hold?.(url)) await new Promise<void>((r, no) => { held.push(r); signal?.addEventListener('abort', () => no(Object.assign(new Error('stopped'), { name: 'AbortError' }))) })
    return inner.download(url, dir, file, onProgress, signal)
  }
  const deps: SetupDeps = { getHardware: async () => m1max, getCatalog: async () => catalog, modelsDir: root, download: { ...inner, download }, sha256Override: 'FAKE', retryDelaysMs: [0], notesRetryMs: [0], notesElsewhere: o.elsewhere }
  const c = new SetupController(deps)
  const llm = () => existsSync(join(root, 'llm')) ? readdirSync(join(root, 'llm')) : []
  return { c, root, asked, llm, release: () => held.splice(0).forEach((r) => r()) }
}

describe('notes written by another AI', () => {
  it('a start with another AI chosen downloads speech and search, never a notes model', async () => {
    const { c, asked } = setup({ elsewhere: () => true })
    await c.start(); await c.idle()
    expect(c.state.phase).toBe('ready')
    expect(asked).not.toContain(starterUrl)
    expect(asked).not.toContain(bigUrl)
    expect(asked).toContain(catalog.embedding.url)
    expect(c.notesPath()).toBeUndefined()
    // the better model is not on offer either
    expect(c.state.notesUpgradeBytes).toBeUndefined()
    expect(c.state.notesDownloading).toBeUndefined()
  })

  it('removes the notes models and says how much space that was; speech and search stay', async () => {
    let elsewhere = false
    const { c, llm, root } = setup({ elsewhere: () => elsewhere })
    await c.start(); await c.idle()
    expect(llm()).toEqual(expect.arrayContaining([name(starterUrl), name(bigUrl)]))
    const bytes = c.notesBytes()
    expect(bytes).toBeGreaterThan(0)
    elsewhere = true
    await c.dropNotesModels()
    expect(llm().filter((f) => !f.startsWith('.'))).toEqual([])
    expect(c.notesPath()).toBeUndefined()
    expect(c.notesBytes()).toBe(0)
    expect(c.installed()?.asr).toBeTruthy()
    expect(c.installed()?.embed && existsSync(c.installed()!.embed!)).toBe(true)
    expect(readdirSync(join(root, 'asr')).length).toBeGreaterThan(0)
    expect(c.state.notesUpgradeBytes).toBeUndefined()
  })

  it('stops a notes download still running, and removes what it had', async () => {
    let elsewhere = false
    const { c, llm, asked } = setup({ elsewhere: () => elsewhere, hold: (u) => u === starterUrl })
    await c.start()
    await vi.waitFor(() => expect(asked).toContain(starterUrl))
    elsewhere = true
    await c.dropNotesModels()
    expect(c.state.notesDownloading).toBeUndefined()
    expect(llm().filter((f) => !f.startsWith('.'))).toEqual([])
    await c.idle()
    expect(asked).not.toContain(bigUrl)
  })

  it('back to this computer: the first notes model downloads again with its progress, then the better one, and notes are told', async () => {
    let elsewhere = true
    const { c, asked } = setup({ elsewhere: () => elsewhere })
    const arrived = vi.fn()
    c.onNotesModel(arrived)
    await c.start(); await c.idle()
    const states: boolean[] = []
    c.onState((s) => { if (s.notesDownloading) states.push(true) })
    elsewhere = false
    c.restoreNotes()
    await vi.waitFor(() => expect(c.notesPath()).toBeTruthy())
    await c.idle()
    expect(states.length).toBeGreaterThan(0)
    expect(asked.filter((u) => u === starterUrl)).toHaveLength(1)
    expect(asked).toContain(bigUrl)
    expect(arrived).toHaveBeenCalledTimes(1)
    expect(c.state.notesUpgradeBytes).toBeGreaterThan(0)
  })

  it('local models kept as a backup are used again after a restart, the first one alone too; nothing new downloads', async () => {
    const first = setup({ elsewhere: () => false })
    await first.c.start(); await first.c.idle()
    expect(first.c.notesDownloadBytes()).toBeGreaterThan(0)
    rmSync(join(first.root, 'llm', name(bigUrl))); rmSync(join(first.root, 'llm', name(bigUrl) + '.ok'))
    const again = setup({ elsewhere: () => true, root: first.root })
    await again.c.start(); await again.c.idle()
    expect(again.c.notesPath()).toMatch(/E4B/)
    expect(again.asked.filter((u) => u === starterUrl || u === bigUrl)).toEqual([])
  })

  it('a backup model deleted from the Models list is forgotten, so nothing tries to load it', async () => {
    const { c, root } = setup({ elsewhere: () => false })
    await c.start(); await c.idle()
    rmSync(join(root, 'llm', name(bigUrl)))
    c.forgetMissingNotes()
    expect(c.notesPath()).toMatch(/E4B/)
    rmSync(join(root, 'llm', name(starterUrl)))
    c.forgetMissingNotes()
    expect(c.notesPath()).toBeUndefined()
  })

  it('a start with this computer chosen and the model files missing downloads them, as always', async () => {
    const { c, asked } = setup({ elsewhere: () => false })
    await c.start(); await c.idle()
    expect(asked).toContain(starterUrl)
  })
})

// Settings → Models, "Not on this Mac": the notes model this computer would use, when it isn't here, can be downloaded
// on its own while another AI writes the notes (it is kept as a backup), without switching back
describe('notes models that are not on this computer', () => {
  const bigPath = (root: string) => join(root, 'llm', name(bigUrl))
  it('lists the better notes model once the local models are deleted, with its size, and nothing while it is here', async () => {
    let elsewhere = false
    const { c, root } = setup({ elsewhere: () => elsewhere })
    await c.start(); await c.idle()
    expect(c.notesMissing()).toEqual([])
    elsewhere = true
    await c.dropNotesModels()
    expect(c.notesMissing()).toEqual([{ path: bigPath(root), bytes: expect.any(Number) }])
    expect(c.notesMissing()[0].bytes).toBeGreaterThan(1e9)
  })

  it('downloads it as a backup while another AI writes the notes: it is used if that AI fails, and nothing else downloads', async () => {
    let elsewhere = false
    const { c, root, asked } = setup({ elsewhere: () => elsewhere })
    await c.start(); await c.idle()
    elsewhere = true
    await c.dropNotesModels()
    asked.length = 0
    expect(c.downloadNotes(bigPath(root))).toBe(true)
    await c.idle()
    expect(asked).toEqual([bigUrl])
    expect(c.notesPath()).toBe(bigPath(root))
    expect(c.notesMissing()).toEqual([])
    // only this computer's own notes models can be asked for
    expect(c.downloadNotes(join(root, 'llm', 'other.gguf'))).toBe(false)
  })

  it('switching back says what downloads: the first model, then the better one, each with its size', async () => {
    let elsewhere = false
    const { c } = setup({ elsewhere: () => elsewhere })
    await c.start(); await c.idle()
    elsewhere = true
    await c.dropNotesModels()
    const starter = catalog.models.find((m) => m.starter)!, big = catalog.models.find((m) => m.id === 'gemma-4-26b-a4b')!
    expect(c.notesToDownload()).toEqual([{ name: starter.name, bytes: expect.any(Number) }, { name: big.name, bytes: expect.any(Number) }])
  })
})
