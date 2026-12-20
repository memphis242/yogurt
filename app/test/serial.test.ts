import { describe, expect, it } from 'vitest'
import { prioritized, serial } from '../src/engine/serial'

describe('serial (I2/I6: engine requests run one at a time)', () => {
  it('runs tasks strictly in order, never overlapping', async () => {
    const run = serial()
    const log: string[] = []
    const task = (name: string, ms: number) => run(async () => { log.push(`start ${name}`); await new Promise((r) => setTimeout(r, ms)); log.push(`end ${name}`) })
    await Promise.all([task('chat', 30), task('load', 5), task('chat2', 1)])
    expect(log).toEqual(['start chat', 'end chat', 'start load', 'end load', 'start chat2', 'end chat2'])
  })
  it('a failing task does not block the queue', async () => {
    const run = serial()
    await expect(run(async () => { throw new Error('x') })).rejects.toThrow('x')
    await expect(run(async () => 42)).resolves.toBe(42)
  })
})

describe('prioritized', () => {
  it('runs one at a time; a first task goes before those still waiting, after the one running', async () => {
    const run = prioritized()
    const order: string[] = []
    let release!: () => void
    const running = run(() => new Promise<void>((r) => { release = r }).then(() => { order.push('running') }))
    const later = [run(async () => { order.push('batch 1') }), run(async () => { order.push('batch 2') }), run(async () => { order.push('search') }, true)]
    await new Promise((r) => setTimeout(r, 0))
    release()
    await Promise.all([running, ...later])
    expect(order).toEqual(['running', 'search', 'batch 1', 'batch 2'])
  })
  it('first tasks keep their own order among themselves, all before the others waiting', async () => {
    const run = prioritized()
    const order: string[] = []
    let release!: () => void
    const running = run(() => new Promise<void>((r) => { release = r }))
    const later = [run(async () => { order.push('batch') }), run(async () => { order.push('search 1') }, true), run(async () => { order.push('search 2') }, true), run(async () => { order.push('batch 2') }), run(async () => { order.push('search 3') }, true)]
    await new Promise((r) => setTimeout(r, 0))
    release()
    await Promise.all([running, ...later])
    expect(order).toEqual(['search 1', 'search 2', 'search 3', 'batch', 'batch 2'])
  })
  it('a failing task fails alone, and the next still runs', async () => {
    const run = prioritized()
    await expect(run(async () => { throw new Error('boom') })).rejects.toThrow('boom')
    expect(await run(async () => 2)).toBe(2)
  })
})
