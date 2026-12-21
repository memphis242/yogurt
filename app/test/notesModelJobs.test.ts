import { describe, expect, it } from 'vitest'
import type { Sampling } from '@yogurt/picker'
import { createNotesModel } from '../src/main/notes/model'
import type { ChatRequest, Engine } from '../src/main/engine'
import type { ModelJob } from '../src/shared/modelChoice'

const HOT: Sampling = { temperature: 1, topP: 0.95, topK: 64, minP: 0, repeatPenalty: 1.05, presencePenalty: 0.5 }

function rig(paths: Partial<Record<ModelJob, string>>, o: { sampling?: Record<string, Sampling>; cpu?: Set<string> } = {}) {
  const loads: string[] = [], chats: ChatRequest[] = [], agents: unknown[] = []
  const engine = {
    load: async (path: string) => { loads.push(path); return { contextSize: 8192 } },
    unload: async () => {}, count: async (texts: string[]) => texts.map(t => t.length), preload: async () => 0,
    chat: async (req: ChatRequest) => { chats.push(req); return 'ok' },
    agent: async (req: unknown) => { agents.push(req); return { text: '', history: [], calls: [], read: 0, written: 0 } },
    onExit: () => {},
  } as unknown as Engine
  const model = createNotesModel({ engine, modelPath: (job) => paths[job ?? 'summary'] ?? paths.summary,
    sampling: (path) => o.sampling?.[path], processorOnly: (path) => !!o.cpu?.has(path) })
  return { model, loads, chats, agents }
}

describe('the notes model, by job', () => {
  it('loads the model chosen for the job, and the same one is not loaded twice', async () => {
    const r = rig({ summary: '/big.gguf', small: '/small.gguf' })
    await r.model.llm(undefined, 'summary')
    await r.model.llm(undefined, 'ask') // follows the summaries
    await r.model.llm(undefined)
    expect(r.loads).toEqual(['/big.gguf'])
    expect(r.model.needsLoad('summary')).toBe(false)
    expect(r.model.needsLoad('small')).toBe(true)
    await r.model.llm(undefined, 'small')
    expect(r.loads).toEqual(['/big.gguf', '/small.gguf'])
    expect(r.model.loaded()).toBe('/small.gguf')
    expect(r.model.needsLoad('summary')).toBe(true)
  })
  it('every answer and every Ask turn carries the loaded model’s own sampling; a job’s colder temperature stays beside it', async () => {
    const r = rig({ summary: '/big.gguf' }, { sampling: { '/big.gguf': HOT } })
    const llm = await r.model.llm(undefined, 'summary')
    await llm.chat('Summarise', () => {})
    await llm.chat('Title', () => {}, { temperature: 0.3, maxTokens: 40 })
    expect(r.chats[0].sampling).toEqual(HOT)
    expect(r.chats[0].temperature).toBeUndefined()
    expect(r.chats[1]).toMatchObject({ sampling: HOT, temperature: 0.3, maxTokens: 40 })
    await llm.agent!({ history: [], maxTokens: 10 }, () => {})
    expect(r.agents[0]).toMatchObject({ sampling: HOT, maxTokens: 10 })
  })
  it('a model the catalog does not know is asked as before, with nothing added', async () => {
    const r = rig({ summary: '/other.gguf' })
    const llm = await r.model.llm()
    await llm.chat('x', () => {})
    expect('sampling' in r.chats[0]).toBe(false)
  })
  it('keeping a loaded model off the graphics, or allowing them again, loads it again', async () => {
    const cpu = new Set<string>()
    const r = rig({ summary: '/big.gguf' }, { cpu })
    await r.model.llm()
    cpu.add('/big.gguf')
    expect(r.model.needsLoad()).toBe(true)
    await r.model.llm()
    expect(r.loads).toEqual(['/big.gguf', '/big.gguf'])
    await r.model.llm()
    expect(r.loads.length).toBe(2)
    cpu.clear()
    await r.model.llm()
    expect(r.loads.length).toBe(3)
  })
})
