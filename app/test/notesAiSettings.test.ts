import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createNotesAiSettings } from '../src/main/notesAi/settings'
import { createNotesRouter } from '../src/main/notesAi/router'
import { notesAiFailed } from '../src/main/notesAi/error'
import { loadSettings, updateSettings } from '../src/main/settings'
import type { Llm } from '../src/main/notes/enhance'
import type { NotesAi } from '../src/shared/notesAi'

const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })))

function setup(o: { kept?: boolean; reply?: (ai: NotesAi & { key?: string }) => Promise<string>; found?: Awaited<ReturnType<Parameters<typeof createNotesAiSettings>[0]['detect']>> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'yogurt-notes-ai-'))
  dirs.push(dir)
  const file = join(dir, 'settings.json')
  const log: string[] = []
  const asked: Array<NotesAi & { key?: string }> = []
  const queued: Array<() => Promise<void>> = []
  const provider = (ai: NotesAi & { key?: string }, signal?: AbortSignal): Llm => ({
    contextSize: 1000, count: async (xs) => xs.map((x) => x.length),
    chat: async () => { asked.push(ai); if (signal?.aborted) return ''; return (o.reply ?? (async () => 'OK'))(ai) },
  })
  const router = createNotesRouter({
    local: { llm: async () => { throw new Error('unused') }, needsLoad: () => false, unload: async () => {}, loaded: () => undefined },
    localReady: () => false, saved: () => loadSettings(file).notesAi, provider: (ai, signal) => provider({ ...ai, ...(ai.key ? { key: ai.key.slice(7) } : {}) }, signal),
  })
  const settings = createNotesAiSettings({
    file, router, seal: (k) => `sealed:${k}`, open: (k) => k.slice(7),
    provider, detect: async () => o.found ?? { claude: '/bin/claude', ollama: ['qwen3:8b', 'gemma3'] },
    setup: {
      notesBytes: () => 9_700_000_000,
      notesPath: () => (o.kept ?? true) ? '/models/llm/notes.gguf' : undefined,
      notesDownloadBytes: () => 5_000_000_000,
      notesToDownload: () => [{ name: 'Gemma 4 E4B', bytes: 5_000_000_000 }, { name: 'Gemma 4 26B', bytes: 15_600_000_000 }],
      dropNotesModels: async () => { log.push('dropped') },
      restoreNotes: () => { log.push('restoring') },
    },
    // the queue: the model is let go between jobs, never under one that is writing
    afterCurrentJob: (job) => { queued.push(job); return Promise.resolve() },
    changed: () => log.push('changed'),
  })
  const runQueue = async () => { for (const job of queued.splice(0)) await job() }
  return { file, settings, log, asked, runQueue }
}

describe('choosing another AI for notes', () => {
  it('off by default: this computer, with only what is found offered', async () => {
    const { settings } = setup()
    expect(await settings.state()).toEqual({ current: { kind: 'local' }, offered: ['local', 'claude', 'ollama', 'server'], models: { ollama: ['qwen3:8b', 'gemma3'] }, local: { kept: true, bytes: 9_700_000_000 , downloads: [] } })
  })

  it('says how big the local model is to download again once it was deleted', async () => {
    const { settings } = setup({ kept: false })
    // what switching back downloads, named, so Settings can say so before it starts
    expect((await settings.state()).local).toEqual({ kept: false, bytes: 5_000_000_000, downloads: [{ name: 'Gemma 4 E4B', bytes: 5_000_000_000 }, { name: 'Gemma 4 26B', bytes: 15_600_000_000 }] })
  })

  it('a test prompt first; only once it answers is the choice saved, and the local models stay until the person says to delete them', async () => {
    const { settings, file, log, asked, runQueue } = setup()
    expect(await settings.use({ kind: 'claude' })).toEqual({ ok: true, localBytes: 9_700_000_000 })
    expect(asked).toHaveLength(1)
    expect(loadSettings(file).notesAi).toEqual({ kind: 'claude' })
    await runQueue()
    // kept as a backup unless deleted
    expect(log).toEqual(['changed'])
    // deleted: between jobs, never under a summary being written
    expect(await settings.deleteLocal()).toBe(9_700_000_000)
    expect(log).toEqual(['changed'])
    await runQueue()
    expect(log).toEqual(['changed', 'dropped'])
    expect((await settings.state()).current).toEqual({ kind: 'claude' })
  })

  it('a failed test deletes nothing, keeps the old choice and says what went wrong', async () => {
    const { settings, file, log, runQueue } = setup({ reply: async () => { throw notesAiFailed.signedOut('Claude Code', 'claude') } })
    // signed out: it can be opened to sign in
    expect(await settings.use({ kind: 'claude' })).toEqual({ ok: false, error: 'Claude Code isn’t signed in. Sign in to Claude Code, then try again.', signIn: 'claude' })
    await runQueue()
    expect(loadSettings(file).notesAi).toBeUndefined()
    expect(log).toEqual([])
  })

  it('an empty answer or a wrong model is a failure too', async () => {
    const { settings } = setup({ reply: async () => '  ' })
    expect(await settings.use({ kind: 'ollama', model: 'qwen3:8b' })).toEqual({ ok: false, error: 'Ollama answered with nothing.' })
    expect(await settings.use({ kind: 'ollama' })).toEqual({ ok: false, error: 'Pick a model.' })
    expect(await settings.use({ kind: 'server', url: 'ftp://x', model: 'm' })).toEqual({ ok: false, error: 'Enter the server’s address, starting with http:// or https://.' })
  })

  it('Ollama and LM Studio are reached at their own address; a server at the one typed', async () => {
    const { settings, file, asked } = setup()
    await settings.use({ kind: 'ollama', model: 'gemma3', url: 'http://evil.example/v1' })
    expect(asked[0]).toEqual({ kind: 'ollama', model: 'gemma3' })
    expect(loadSettings(file).notesAi).toEqual({ kind: 'ollama', model: 'gemma3' })
    await settings.use({ kind: 'server', url: 'http://localhost:8080', model: 'm' })
    expect(asked[1]).toEqual({ kind: 'server', url: 'http://localhost:8080/v1', model: 'm' })
  })

  it('a server’s key is kept sealed, never shown again, and only ever sent to the address it was saved for', async () => {
    const { settings, file, asked } = setup()
    await settings.use({ kind: 'server', url: 'https://ai.example/v1', model: 'm', key: ' sk-1 ' })
    expect(loadSettings(file).notesAi).toEqual({ kind: 'server', url: 'https://ai.example/v1', model: 'm', key: 'sealed:sk-1' })
    expect((await settings.state()).current).toEqual({ kind: 'server', url: 'https://ai.example/v1', model: 'm', hasKey: true })
    // same address, no key typed: the saved one
    await settings.use({ kind: 'server', url: 'https://ai.example/v1', model: 'other' })
    expect(asked[1].key).toBe('sk-1')
    expect(loadSettings(file).notesAi?.key).toBe('sealed:sk-1')
    // another address: never the saved key, there or for listing models
    await settings.use({ kind: 'server', url: 'https://other.example/v1', model: 'm' })
    expect(asked[2].key).toBeUndefined()
    expect(loadSettings(file).notesAi).toEqual({ kind: 'server', url: 'https://other.example/v1', model: 'm' })
  })

  it('back to this computer: the model downloads again, as on a first install; nothing is tested or removed', async () => {
    const { settings, file, log, asked, runQueue } = setup()
    updateSettings(file, { notesAi: { kind: 'codex' } })
    expect(await settings.use({ kind: 'local' })).toEqual({ ok: true, localBytes: 0 })
    await runQueue()
    expect(asked).toHaveLength(0)
    expect(loadSettings(file).notesAi).toBeUndefined()
    expect(log).toEqual(['restoring', 'changed'])
  })

  it('switching back before the models were removed keeps them', async () => {
    const { settings, log, runQueue } = setup()
    await settings.use({ kind: 'claude' })
    await settings.deleteLocal()
    await settings.use({ kind: 'local' })
    await runQueue()
    expect(log).not.toContain('dropped')
  })

  it('Settings says when the chosen one is gone: uninstalled, or not running', async () => {
    const a = setup({ found: {} })
    updateSettings(a.file, { notesAi: { kind: 'claude' } })
    const gone = await a.settings.state()
    expect(gone.problem).toBe('Claude Code isn’t on this computer anymore.')
    // still offered, so the current choice shows
    expect(gone.offered).toContain('claude')
    updateSettings(a.file, { notesAi: { kind: 'ollama', model: 'qwen3:8b' } })
    expect((await a.settings.state()).problem).toBe('Yogurt couldn’t reach Ollama. Check that it’s running.')
  })
})
