import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import type { CatalogModel, Hardware } from '@yogurt/picker'
import { createModelChoice, filesOf, type ModelFilePart } from '../src/main/modelChoice'
import type { ModelChoices, RuntimeChange } from '../src/shared/modelChoice'

const model = (id: string, sizeGB: number, paramsB: number, activeParamsB: number, more: Partial<CatalogModel> = {}): CatalogModel => ({
  id, name: id.toUpperCase(), family: 'x', license: 'MIT', agentScore: 5, chatScore: 5, contextMax: 131072, minAppVersion: '0', addedAt: '2026-01-01', starter: false,
  builds: [{ quant: 'Q4', url: `https://example.test/${id}.gguf`, sha256: 'a'.repeat(64), sizeGB, paramsB, activeParamsB }], ...more })
const small = model('small', 5, 8, 4, { starter: true })
const big = model('big', 15.7, 30, 30, { manual: true, sampling: { temperature: 1, topP: 0.95, topK: 64, minP: 0, repeatPenalty: 1.05, presencePenalty: 0.5 } })
const huge = model('huge', 200, 300, 300, { manual: true })
const split: CatalogModel = { ...model('split', 33, 35, 3, { manual: true }), builds: [{ quant: 'Q4', url: 'https://example.test/split-00001-of-00002.gguf', sha256: 'b'.repeat(64), sizeGB: 33, paramsB: 35, activeParamsB: 3,
  parts: [{ url: 'https://example.test/split-00002-of-00002.gguf', sha256: 'c'.repeat(64), bytes: 32_000_000_000 }] }] }
const hw: Hardware = { os: 'linux', arch: 'x64', cpuModel: 'Ryzen', totalRamGB: 67, freeDiskGB: 500, gpu: { kind: 'none', name: '', vramGB: 0 }, cores: 32 }

function rig(o: { failing?: boolean } = {}) {
  let saved: { localModels?: ModelChoices; modelRuntime?: Record<string, RuntimeChange> } = {}
  const here = new Set<string>(['small.gguf'])
  const downloads = new Map<string, number>()
  const fetched: string[] = []
  let release: (() => void) | undefined
  let changes = 0
  const choice = createModelChoice({
    models: [small, big, huge, split], hardware: async () => hw, dir: '/m/llm',
    settings: () => saved, save: (patch) => { saved = { ...saved, ...patch }; for (const k of Object.keys(saved) as (keyof typeof saved)[]) if (saved[k] === undefined) delete saved[k] },
    automaticPath: () => '/m/llm/small.gguf', verified: (_dir, file) => here.has(file),
    fetch: async (file: ModelFilePart & { dir: string }) => {
      const path = join(file.dir, file.fileName)
      fetched.push(file.fileName); downloads.set(path, 0.5)
      await new Promise<void>(r => { release = r })
      downloads.delete(path)
      if (o.failing) throw new Error('No connection')
      here.add(file.fileName)
      return path
    },
    downloads: () => downloads, elsewhere: () => false, changed: () => { changes++ },
  })
  const step = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); release?.(); release = undefined; for (let i = 0; i < 10; i++) await Promise.resolve() }
  return { choice, saved: () => saved, here, fetched, step, changes: () => changes }
}

describe('a model chosen by hand for a job', () => {
  it('nothing chosen: every job runs with the model this computer was given', () => {
    const { choice } = rig()
    for (const job of ['summary', 'ask', 'small'] as const) expect(choice.pathFor(job)).toBe('/m/llm/small.gguf')
    expect(choice.pathFor()).toBe('/m/llm/small.gguf')
    expect(choice.inUse()).toEqual([])
  })
  it('downloads first, and is used only once it is here; Ask and the small jobs follow the summaries', async () => {
    const r = rig()
    expect(await r.choice.choose('summary', 'big')).toBe(true)
    expect(r.saved().localModels).toEqual({ summary: 'big' })
    // still coming in: the given model writes, and Settings shows the download
    expect(r.choice.pathFor('summary')).toBe('/m/llm/small.gguf')
    const coming = (await r.choice.state()).options.find(o => o.id === 'big')!
    expect(coming).toMatchObject({ here: false, fraction: 0.5, fits: true, slow: true })
    expect(r.choice.inUse()).toEqual(['/m/llm/big.gguf'])
    await r.step()
    expect(r.choice.pathFor('summary')).toBe('/m/llm/big.gguf')
    expect(r.choice.pathFor('ask')).toBe('/m/llm/big.gguf')
    expect(r.choice.pathFor('small')).toBe('/m/llm/big.gguf')
    expect((await r.choice.state()).options.find(o => o.id === 'big')).toMatchObject({ here: true })
  })
  it('a job with a model of its own keeps it, whatever writes the summaries', async () => {
    const r = rig()
    r.here.add('big.gguf')
    await r.choice.choose('summary', 'big')
    await r.choice.choose('small', 'small')
    expect(r.choice.pathFor('small')).toBe('/m/llm/small.gguf')
    expect(r.choice.pathFor('ask')).toBe('/m/llm/big.gguf')
    expect(r.choice.modelFor('ask')?.id).toBe('big')
    // back to the default
    expect(await r.choice.choose('summary', null)).toBe(true)
    expect(r.saved().localModels).toEqual({ small: 'small' })
    expect(r.choice.pathFor('ask')).toBe('/m/llm/small.gguf')
    await r.choice.choose('small', null)
    expect(r.saved()).toEqual({})
  })
  it('refuses a model that does not fit in memory, an unknown one and an unknown job', async () => {
    const r = rig()
    expect(await r.choice.choose('summary', 'huge')).toBe(false)
    expect(await r.choice.choose('summary', 'nope')).toBe(false)
    expect(await r.choice.choose('everything', 'big')).toBe(false)
    expect(r.saved()).toEqual({})
    expect(r.fetched).toEqual([])
    expect((await r.choice.state()).options.find(o => o.id === 'huge')).toMatchObject({ fits: false, slow: false })
  })
  it('a choice saved by hand that the catalog does not have is ignored', () => {
    const r = rig()
    r.choice // settings edited outside the app
    const c = createModelChoice({ models: [small], hardware: async () => hw, dir: '/m/llm', settings: () => ({ localModels: { summary: 'gone', nonsense: 'small' } as ModelChoices }), save: () => {},
      automaticPath: () => '/m/llm/small.gguf', verified: () => true, fetch: async () => '', downloads: () => new Map(), elsewhere: () => false })
    expect(c.pathFor('summary')).toBe('/m/llm/small.gguf')
    expect(c.inUse()).toEqual([])
  })
  it('a build in several files downloads them in order and is used only when the last one is in', async () => {
    const r = rig()
    expect(filesOf(split).map(f => f.fileName)).toEqual(['split-00001-of-00002.gguf', 'split-00002-of-00002.gguf'])
    expect(filesOf(split).reduce((n, f) => n + f.bytes, 0)).toBe(33_000_000_000)
    await r.choice.choose('summary', 'split')
    await r.step()
    expect(r.fetched).toEqual(['split-00001-of-00002.gguf', 'split-00002-of-00002.gguf'])
    expect(r.choice.pathFor('summary')).toBe('/m/llm/small.gguf')
    expect(r.choice.inUse()).toEqual(['/m/llm/split-00001-of-00002.gguf', '/m/llm/split-00002-of-00002.gguf'])
    await r.step()
    expect(r.choice.pathFor('summary')).toBe('/m/llm/split-00001-of-00002.gguf')
  })
  it('a download that fails says so, keeps the choice, and starts again when asked', async () => {
    const r = rig({ failing: true })
    await r.choice.choose('summary', 'big')
    await r.step()
    const o = (await r.choice.state()).options.find(x => x.id === 'big')!
    expect(o).toMatchObject({ here: false, problem: 'No connection' })
    expect(o.fraction).toBeUndefined()
    expect(r.choice.pathFor('summary')).toBe('/m/llm/small.gguf')
    expect(r.saved().localModels).toEqual({ summary: 'big' })
    r.choice.resume()
    await Promise.resolve(); await Promise.resolve()
    expect(r.fetched).toEqual(['big.gguf', 'big.gguf'])
  })
})

describe('how a model runs', () => {
  it('starts with its makers’ values, keeps only what differs, and goes back to them', async () => {
    const r = rig()
    expect(r.choice.samplingFor('/m/llm/big.gguf')).toEqual(big.sampling)
    expect(r.choice.processorOnly('big.gguf')).toBe(false)
    expect(r.choice.setRuntime('big', { temperature: 0.4, topK: 64 })).toBe(true)
    // topK is the makers' own: not kept
    expect(r.saved().modelRuntime).toEqual({ big: { temperature: 0.4 } })
    expect(r.choice.samplingFor('/m/llm/big.gguf')).toEqual({ ...big.sampling, temperature: 0.4 })
    expect(r.choice.setRuntime('big', { processorOnly: true })).toBe(true)
    expect(r.choice.processorOnly('/m/llm/big.gguf')).toBe(true)
    expect(r.saved().modelRuntime).toEqual({ big: { temperature: 0.4, processorOnly: true } })
    const o = (await r.choice.state()).options.find(x => x.id === 'big')!
    expect(o).toMatchObject({ changed: true, onProcessor: true, runtime: { temperature: 0.4, processorOnly: true }, recommended: { temperature: 1, processorOnly: false } })
    // setting a value back to the makers' drops it
    r.choice.setRuntime('big', { temperature: 1 })
    expect(r.saved().modelRuntime).toEqual({ big: { processorOnly: true } })
    expect(r.choice.setRuntime('big', null)).toBe(true)
    expect(r.saved()).toEqual({})
    expect((await r.choice.state()).options.find(x => x.id === 'big')).toMatchObject({ changed: false })
  })
  it('refuses values a model cannot take, and unknown settings', () => {
    const r = rig()
    for (const bad of [{ temperature: 3 }, { temperature: -1 }, { topP: 0 }, { topK: 1.5 }, { repeatPenalty: 0.5 }, { temperature: 'hot' }, { temperature: NaN }, { seed: 1 }, { processorOnly: 'yes' }, [], 'x', 5])
      expect(r.choice.setRuntime('big', bad)).toBe(false)
    expect(r.choice.setRuntime('nope', { temperature: 1 })).toBe(false)
    expect(r.saved()).toEqual({})
  })
  it('a model without values in the catalog shows the engine’s careful default; an unknown file has none', () => {
    const r = rig()
    expect(r.choice.samplingFor('/m/llm/small.gguf')).toEqual({ temperature: 0.6, topP: 0.95, topK: 20, minP: 0, repeatPenalty: 1.05, presencePenalty: 0.5 })
    expect(r.choice.samplingFor('/m/llm/other.gguf')).toBeUndefined()
    expect(r.choice.processorOnly('other.gguf')).toBe(false)
  })
  it('a slow model chosen by hand is given longer before it counts as stuck, a fast one is not', async () => {
    const r = rig()
    expect(r.choice.patience('big.gguf')).toBe(1) // not known before the hardware was looked at
    await r.choice.state()
    expect(r.choice.patience('big.gguf')).toBeGreaterThan(4)
    expect(r.choice.patience('big.gguf')).toBeLessThanOrEqual(12)
    expect(r.choice.patience('small.gguf')).toBe(1)
    expect(r.choice.patience('other.gguf')).toBe(1)
  })
})
