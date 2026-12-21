import { describe, expect, it } from 'vitest'
import { assess, pick } from '../src/pick'
import type { CatalogModel, Hardware } from '../src/types'
import { machines, models } from './fixtures'

const dense: CatalogModel = { ...models[4], id: 'dense-30b', name: 'Dense 30B', manual: true, starter: false, agentScore: 10, chatScore: 10, builds: [{ ...models[4].builds[0], sizeGB: 15.7, paramsB: 30, activeParamsB: 30 }] }
const sparse: CatalogModel = { ...models[4], id: 'sparse-35b', name: 'Sparse 35B', manual: true, starter: false, agentScore: 10, chatScore: 10, builds: [{ ...models[4].builds[0], sizeGB: 32.9, paramsB: 35, activeParamsB: 3 }] }
/** a desktop Ryzen with only its built-in graphics, and 64 GB */
const ryzen64 = (kind: 'unified' | 'none'): Hardware => ({ ...machines.cpu32, cpuModel: 'AMD Ryzen 9 9950X3D 16-Core Processor', totalRamGB: 67.2, freeDiskGB: 500, cores: 32,
  gpu: kind === 'unified' ? { kind, name: 'AMD Radeon Graphics (RADV GFX1151)', vramGB: 2 } : { kind, name: '', vramGB: 0 } })

describe('models chosen by hand', () => {
  it('are never what a computer gets on its own, however good or fast', () => {
    for (const hw of [ryzen64('unified'), ryzen64('none'), machines.m1max32, machines.rtx4090_64]) {
      const r = pick(hw, [...models, dense, sparse])
      const offered = [r.recommended, r.starter, r.faster, r.smarter, ...r.all].map(c => c?.model.id)
      expect(offered).not.toContain('dense-30b')
      expect(offered).not.toContain('sparse-35b')
      expect(r.unavailable.map(u => u.model.id)).not.toContain('dense-30b')
      // and the pick is what it was without them
      expect(r.recommended?.model.id).toBe(pick(hw, models).recommended?.model.id)
    }
  })
  it('64 GB and built-in graphics: a dense 30B fits and is marked slow; a 35B with 3B active fits and is far faster', () => {
    for (const kind of ['unified', 'none'] as const) {
      const all = assess(ryzen64(kind), [...models, dense, sparse])
      const d = all.find(a => a.model.id === 'dense-30b')!, s = all.find(a => a.model.id === 'sparse-35b')!
      expect(d.choice).not.toBeNull()
      expect(d.slow).toBe(true)
      expect(d.choice!.estTokPerSec).toBeLessThan(6)
      expect(s.choice).not.toBeNull()
      // by the picker's flat figure for a processor it lands just under "writes well"; with graphics sharing the memory, over it
      expect(s.slow).toBe(kind === 'none')
      expect(s.choice!.estTokPerSec).toBeGreaterThan(10)
    }
  })
  it('the processor alone gets more memory for a model chosen by hand than for one picked for it', () => {
    // 32.9 GB is over half of 67 GB, so it is never picked there; by hand it fits in three quarters
    const hw = ryzen64('none')
    expect(pick(hw, [...models, { ...sparse, manual: false }]).all.map(c => c.model.id)).not.toContain('sparse-35b')
    expect(assess(hw, [sparse])[0].choice?.device).toBe('cpu')
  })
  it('a model too big for the memory is listed without a way to run it', () => {
    const a = assess(machines.cpu32, [sparse])[0]
    expect(a.choice).toBeNull()
    expect(a.slow).toBe(false)
  })
  it('a model only for graphics cards can be chosen by hand on the processor, as slow', () => {
    const card = models.find(m => m.gpuOnly)!
    const a = assess(ryzen64('none'), [card])[0]
    expect(a.choice?.device).toBe('cpu')
    expect(pick(ryzen64('none'), models).all.map(c => c.model.id)).not.toContain(card.id)
  })
  it('a Mac keeps the memory left for macOS, chosen by hand or not', () => {
    const a = assess(machines.m4pro24, [{ ...dense, builds: [{ ...dense.builds[0], sizeGB: 15.7 }] }])[0]
    expect(a.choice).toBeNull()
  })
})
