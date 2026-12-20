import { describe, expect, it } from 'vitest'
import { createNotesRouter, providerLlm } from '../src/main/notesAi/router'
import { NotesAiError, notesAiFailed } from '../src/main/notesAi/error'
import type { Llm } from '../src/main/notes/enhance'
import { onThisComputer, sentTo, serverAddress, type NotesAi } from '../src/shared/notesAi'

const answer = (text: string): Llm => ({ contextSize: 1000, count: async (xs) => xs.map((x) => x.length), chat: async (_p, onToken) => { onToken(text); return text } })

function router(o: { saved?: NotesAi; localReady?: boolean; provider?: (ai: NotesAi) => Llm; backupContext?: number } = {}) {
  let saved = o.saved
  const asked: Array<{ ai: NotesAi; signal?: AbortSignal }> = []
  const local = { llm: async () => answer('local'), needsLoad: () => true, unload: async () => {}, loaded: () => 'model.gguf' }
  const r = createNotesRouter({
    local, localReady: () => o.localReady ?? true, saved: () => saved, backupContext: o.backupContext,
    provider: (ai, signal) => { asked.push({ ai, signal }); return (o.provider ?? (() => answer('provider')))(ai) },
  })
  return { r, asked, choose: (ai?: NotesAi) => { saved = ai } }
}

describe('the notes model router', () => {
  it('every caller gets this computer’s model until another AI is chosen, then that one', async () => {
    const { r, choose, asked } = router()
    expect(r.local()).toBe(true)
    expect(await (await r.llm()).chat('hi', () => {})).toBe('local')
    choose({ kind: 'claude' })
    expect(r.local()).toBe(false)
    const signal = new AbortController().signal
    expect(await (await r.llm(signal)).chat('hi', () => {})).toBe('provider')
    // the job's signal goes to the provider, so stopping a job stops what it writes
    expect(asked).toEqual([{ ai: { kind: 'claude' }, signal }])
    choose(undefined)
    expect(await (await r.llm()).chat('hi', () => {})).toBe('local')
  })

  it('is ready for notes at once with another AI; this computer’s model only once it is downloaded', () => {
    const { r, choose } = router({ localReady: false })
    expect(r.ready()).toBe(false)
    choose({ kind: 'ollama', model: 'qwen3' })
    expect(r.ready()).toBe(true)
  })

  it('nothing loads for another AI: no "loading the model" step', () => {
    const { r, choose } = router()
    expect(r.needsLoad()).toBe(true)
    choose({ kind: 'codex' })
    expect(r.needsLoad()).toBe(false)
  })

  it('keeps the last problem in plain words for Settings, and forgets it once an answer comes', async () => {
    let fail = true
    const { r } = router({ saved: { kind: 'claude' }, provider: () => ({ ...answer('ok'), chat: async () => { if (fail) throw new NotesAiError('Claude Code isn’t signed in.'); return 'ok' } }) })
    await expect((await r.llm()).chat('hi', () => {})).rejects.toThrow('Claude Code isn’t signed in.')
    expect(r.problem()).toBe('Claude Code isn’t signed in.')
    fail = false
    await (await r.llm()).chat('hi', () => {})
    expect(r.problem()).toBeUndefined()
  })

  it('a provider that is gone fails the job with its plain reason', async () => {
    const { r } = router({ saved: { kind: 'codex' }, provider: () => { throw new NotesAiError('Codex isn’t on this computer anymore.') } })
    await expect(r.llm()).rejects.toThrow('Codex isn’t on this computer anymore.')
    expect(r.problem()).toBe('Codex isn’t on this computer anymore.')
  })
})

describe('falling back to the local model kept as a backup', () => {
  const here = process.platform === 'darwin' ? 'Mac' : 'PC'
  const unreachable = (calls: string[]): Llm => ({ ...answer('x'), contextSize: 128_000, chat: async () => { calls.push('provider'); throw notesAiFailed.unreachable('Ollama') } })

  it('writes with the local model when the chosen AI can’t be reached, and says so once for the whole job', async () => {
    const calls: string[] = []
    const { r } = router({ saved: { kind: 'ollama', model: 'm' }, provider: () => unreachable(calls) })
    const llm = await r.llm()
    const tokens: string[] = []
    expect(await llm.chat('hi', (t) => tokens.push(t))).toBe('local')
    expect(tokens).toEqual(['local'])
    expect(llm.fallback?.()).toBe(`Written on this ${here} because Ollama couldn’t be reached.`)
    // the next answer in the same job goes straight to the local model
    await llm.chat('again', () => {})
    expect(calls).toEqual(['provider'])
    // Settings still hears why
    expect(r.problem()).toBe('Yogurt couldn’t reach Ollama. Check that it’s running.')
  })

  it('every kind of "can’t be reached": not installed, not signed in, too slow, stopped before a word', async () => {
    for (const e of [notesAiFailed.gone('Claude Code'), notesAiFailed.signedOut('Claude Code', 'claude'), notesAiFailed.slow('Claude'), notesAiFailed.stalled('Ollama')]) {
      const { r } = router({ saved: { kind: 'claude' }, provider: () => ({ ...answer('x'), chat: async () => { throw e } }) })
      expect(await (await r.llm()).chat('hi', () => {})).toBe('local')
    }
    const { r } = router({ saved: { kind: 'claude' }, provider: () => { throw notesAiFailed.gone('Claude Code') } })
    const llm = await r.llm()
    expect(await llm.chat('hi', () => {})).toBe('local')
    expect(llm.fallback?.()).toBe(`Written on this ${here} because Claude couldn’t be reached.`)
  })

  it('never when the local models were deleted, when it answered wrongly, or after it wrote something', async () => {
    const deleted = router({ saved: { kind: 'ollama', model: 'm' }, localReady: false, provider: () => unreachable([]) })
    await expect((await deleted.r.llm()).chat('hi', () => {})).rejects.toThrow('Yogurt couldn’t reach Ollama')
    const wrongKey = router({ saved: { kind: 'server', url: 'https://x.example/v1', model: 'm' }, provider: () => ({ ...answer('x'), chat: async () => { throw notesAiFailed.key('x.example') } }) })
    await expect((await wrongKey.r.llm()).chat('hi', () => {})).rejects.toThrow('didn’t accept the key')
    const partway = router({ saved: { kind: 'ollama', model: 'm' }, provider: () => ({ ...answer('x'), chat: async (_p, onToken) => { onToken('Half'); throw notesAiFailed.stalled('Ollama') } }) })
    await expect((await partway.r.llm()).chat('hi', () => {})).rejects.toThrow('stopped answering')
  })

  it('with a backup, long meetings are cut to what the local model can read, so falling back never overflows it', async () => {
    const { r } = router({ saved: { kind: 'claude' }, backupContext: 32_768, provider: () => ({ ...answer('x'), contextSize: 128_000 }) })
    expect((await r.llm()).contextSize).toBe(32_768)
    const none = router({ saved: { kind: 'claude' }, localReady: false, backupContext: 32_768, provider: () => ({ ...answer('x'), contextSize: 128_000 }) })
    expect((await none.r.llm()).contextSize).toBe(128_000)
  })
})

describe('picking the provider', () => {
  it('a command-line AI that is no longer installed says so', () => {
    expect(() => providerLlm({ kind: 'claude' }, { cli: () => undefined })).toThrow('Claude Code isn’t on this computer anymore.')
  })
  it('Ollama and LM Studio are servers at their own address on this computer', () => {
    expect(providerLlm({ kind: 'ollama', model: 'qwen3' }, { cli: () => undefined }).contextSize).toBeGreaterThan(8000)
    expect(providerLlm({ kind: 'codex' }, { cli: () => '/bin/codex' }).contextSize).toBeGreaterThan(8000)
  })
})

describe('server addresses', () => {
  it('adds /v1 to a bare address and drops a trailing slash', () => {
    expect(serverAddress(' http://localhost:8080 ')).toBe('http://localhost:8080/v1')
    expect(serverAddress('https://example.com/api/v1/')).toBe('https://example.com/api/v1')
    expect(serverAddress('ftp://example.com')).toBeUndefined()
    expect(serverAddress('not an address')).toBeUndefined()
  })
  it('knows which addresses are this computer', () => {
    for (const url of ['http://localhost:1234/v1', 'http://127.0.0.1:11434/v1', 'http://[::1]:8080/v1']) expect(onThisComputer(url)).toBe(true)
    for (const url of ['http://192.168.1.4:8080/v1', 'https://example.com/v1']) expect(onThisComputer(url)).toBe(false)
  })
  it('says where meeting text goes: nowhere for this computer, Ollama, LM Studio or a server here', () => {
    expect(sentTo({ kind: 'local' })).toBeUndefined()
    expect(sentTo({ kind: 'ollama', model: 'x' })).toBeUndefined()
    expect(sentTo({ kind: 'lmstudio', model: 'x' })).toBeUndefined()
    expect(sentTo({ kind: 'server', url: 'http://localhost:8080/v1', model: 'x' })).toBeUndefined()
    expect(sentTo({ kind: 'claude' })).toEqual({ company: 'Anthropic', app: 'Claude' })
    expect(sentTo({ kind: 'codex' })).toEqual({ company: 'OpenAI', app: 'ChatGPT' })
    expect(sentTo({ kind: 'server', url: 'https://example.com/api/v1', model: 'x' })).toEqual({ address: 'example.com' })
  })
})
