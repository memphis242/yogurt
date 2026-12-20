import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createEmbedder } from '../src/main/library/embedder'
import { docText, GEMMA_FORMAT, queryText, type EmbeddingFormat } from '../src/main/library/vectors'

/** a stand-in utility process: how it was started, what it was sent */
class Proc extends EventEmitter {
  sent: any[] = []
  constructor(public env?: Record<string, string | undefined>, public serviceName?: string) { super() }
  postMessage(m: any) { this.sent.push(m) }
  kill() { queueMicrotask(() => this.emit('exit', 0)); return true }
}
const procs: Proc[] = []
vi.mock('electron', () => ({ utilityProcess: { fork: (_p: string, _a: string[], o: { env?: Record<string, string>; serviceName?: string }) => { const p = new Proc(o.env, o.serviceName); procs.push(p); return p } } }))
const { UtilityEngine } = await import('../src/main/engine')

beforeEach(() => { procs.length = 0 })
afterEach(() => { vi.restoreAllMocks() })

describe('the search engine: the embedding model in a process of its own', () => {
  it('runs on the processor alone, under its own name; the notes engine is as before', async () => {
    const search = new UtilityEngine('engine.js', { cpuOnly: true, serviceName: 'Yogurt Search' })
    search.embed('/m/bge.gguf', ['hello']).catch(() => {})
    await vi.waitFor(() => expect(procs).toHaveLength(1))
    expect(procs[0].env?.YOGURT_ENGINE_GPU).toBe('off')
    expect(procs[0].serviceName).toBe('Yogurt Search')
    expect(procs[0].sent[0]).toMatchObject({ type: 'embed', modelPath: '/m/bge.gguf', texts: ['hello'] })
    const notes = new UtilityEngine('engine.js', {})
    notes.count(['x']).catch(() => {})
    await vi.waitFor(() => expect(procs).toHaveLength(2))
    expect(procs[1].env?.YOGURT_ENGINE_GPU).toBeUndefined()
    expect(procs[1].serviceName).toBe('Yogurt Notes')
    search.dispose(); notes.dispose()
  })

  it('answers a query while the notes engine is still busy writing', async () => {
    const notes = new UtilityEngine('engine.js', {})
    const search = new UtilityEngine('engine.js', { cpuOnly: true, serviceName: 'Yogurt Search' })
    const writing = notes.chat({ messages: [{ role: 'user', content: 'Write the notes' }] }, () => {})
    const vector = search.embed('/m/bge.gguf', ['when do we launch?'])
    await vi.waitFor(() => expect(procs).toHaveLength(2))
    const ask = procs[1].sent.find((m) => m.type === 'embed')
    procs[1].emit('message', { id: ask.id, type: 'result', data: [[1, 0]] })
    expect(await vector).toEqual([[1, 0]])
    // the notes are still being written
    expect(procs[0].sent.some((m) => m.type === 'chat')).toBe(true)
    notes.dispose(); search.dispose()
    await writing.catch(() => {})
  })
})

describe('a stuck search engine', () => {
  it('fails the request plainly once embedMs passes, stops the process and starts a fresh one for the next', async () => {
    vi.useFakeTimers()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const search = new UtilityEngine('engine.js', { cpuOnly: true, logName: 'search engine', embedMs: 1000 })
      const stuck = search.embed('/m/bge.gguf', ['hello'])
      const failed = expect(stuck).rejects.toThrow(/search engine took over 1 s/)
      // waiting its turn behind other requests does not count
      await vi.advanceTimersByTimeAsync(5000)
      expect(procs).toHaveLength(1)
      procs[0].emit('message', { id: procs[0].sent[0].id, type: 'started' })
      await vi.advanceTimersByTimeAsync(1001)
      await failed
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('search engine: embedding 1 text took over 1 s'))
      search.embed('/m/bge.gguf', ['again']).catch(() => {})
      expect(procs).toHaveLength(2)
      expect(procs[1].sent[0]).toMatchObject({ type: 'embed', texts: ['again'] })
      search.dispose()
    } finally { vi.useRealTimers() }
  })
  it('a search is marked urgent, so it goes ahead of index batches waiting in the engine', async () => {
    const embed = vi.fn(async (_p: string, texts: string[], _o?: { urgent?: boolean }) => texts.map(() => [1, 0]))
    const embedder = createEmbedder({ engine: { embed, unloadEmbed: async () => {} }, modelPath: () => '/m/bge.gguf', id: 'bge', dims: 2 })
    await embedder.docs([{ title: 'A', text: 'x' }])
    await embedder.query('y')
    expect(embed.mock.calls.map((c) => c[2])).toEqual([undefined, { urgent: true }])
  })
})

describe('embedding formats', () => {
  const bge: EmbeddingFormat = { query: 'Represent this sentence for searching relevant passages: {query}', document: '{title}\n{text}', maxChars: 20 }
  it("EmbeddingGemma's stays the default", () => {
    expect(queryText('when?')).toBe(GEMMA_FORMAT.query.replace('{query}', 'when?'))
    expect(docText('Sync', 'Bo: hi')).toBe('title: Sync | text: Bo: hi')
  })
  it('fills another model\'s placeholders once, leaving braces typed by people as they are', () => {
    expect(queryText('price {text}?', bge)).toBe('Represent this sentence for searching relevant passages: price {text}?')
    expect(docText('{query} review', 'Bo: $& and $1', bge)).toBe('{query} review\nBo: $& and $1')
    expect(docText('  ', 'Bo: hi', bge)).toBe('Bo: hi')
    expect(docText('', 'Bo: hi')).toBe('title: none | text: Bo: hi')
    expect(docText('  ', 'x', bge)).toBe('x')
  })
  it('the embedder uses the format and cuts each text at its maxChars', async () => {
    const embed = vi.fn(async (_p: string, texts: string[]) => texts.map(() => [3, 4]))
    const embedder = createEmbedder({ engine: { embed, unloadEmbed: async () => {} }, modelPath: () => '/m/bge.gguf', id: 'bge-small', dims: 2, format: bge })
    expect(await embedder.query('launch date')).toEqual(Float32Array.from([0.6, 0.8]))
    await embedder.docs([{ title: 'Plan', text: 'x'.repeat(100) }])
    expect(embed.mock.calls[0][1]).toEqual([bge.query.replace('{query}', 'launch date').slice(0, 20)])
    expect(embed.mock.calls[1][1]).toEqual([('Plan\n' + 'x'.repeat(100)).slice(0, 20)])
    expect(embedder.model()).toMatch(/^bge-small@2:[0-9a-f]{8}$/)
    // new prompts or a new length cut: a new name, so vectors made the old way are made again
    const other = createEmbedder({ engine: { embed, unloadEmbed: async () => {} }, modelPath: () => '/m/bge.gguf', id: 'bge-small', dims: 2, format: { ...bge, document: '{text}' } })
    expect(other.model()).not.toBe(embedder.model())
  })
  it('a vector shorter than the dims kept is refused, not padded', async () => {
    const embedder = createEmbedder({ engine: { embed: async () => [[1]], unloadEmbed: async () => {} }, modelPath: () => '/m/bge.gguf', id: 'bge-small', dims: 2, format: bge })
    await expect(embedder.query('x')).rejects.toThrow(/1 numbers.*keeps 2/)
  })
})
