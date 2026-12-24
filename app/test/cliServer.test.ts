import { describe, expect, it } from 'vitest'
import { Duplex } from 'node:stream'
import { CLI_MAX_LINE, CLI_PROTOCOL } from '../src/shared/cliProtocol'
import { CliFailure, handleCliConnection, type CliApp } from '../src/main/cli/server'

const tick = () => new Promise<void>(resolve => setImmediate(resolve))
const standin = (overrides: Partial<CliApp> = {}): CliApp => ({ activity: async () => ({ meetings: [] }), models: async () => ({ speech: [], notes: [] }), retranscribe: async () => ({ state: 'queued', model: 'speech' }), summarize: async () => ({ state: 'done', model: 'local:model', summary: '# Plan' }), ask: async () => ({ answer: 'Tuesday', sources: [] }), ...overrides })
function connection(app = standin(), quiet = () => false) {
  const lines: Array<Record<string, any>> = []
  const stream = new Duplex({ read() {}, write(chunk, _encoding, done) { lines.push(JSON.parse(chunk.toString())); done() } })
  handleCliConnection(stream, app, { version: 'test', quiet, log: () => {} })
  const raw = (line: string) => stream.push(line)
  const send = (id: number, method: string, params: object = {}) => raw(JSON.stringify({ id, method, params }) + '\n')
  const hello = () => send(0, 'hello', { protocol: CLI_PROTOCOL })
  return { lines, stream, send, raw, hello }
}

describe('CLI stream connections', () => {
  it('reports quiet mode until the person opens the app', async () => {
    let quiet = true
    const c = connection(standin(), () => quiet)
    c.hello(); await tick()
    expect(c.lines.at(-1)?.result.quiet).toBe(true)
    quiet = false
    c.hello(); await tick()
    expect(c.lines.at(-1)?.result.quiet).toBe(false)
    c.stream.destroy()
  })
  it('takes no job once Yogurt is quitting, and says so', async () => {
    let calls = 0, stopping = false
    const lines: Array<Record<string, any>> = []
    const stream = new Duplex({ read() {}, write(chunk, _encoding, done) { lines.push(JSON.parse(chunk.toString())); done() } })
    handleCliConnection(stream, standin({ models: async () => { calls++; return { speech: [], notes: [] } } }), { version: 'test', stopping: () => stopping, log: () => {} })
    const send = (id: number, method: string, params: object = {}) => stream.push(JSON.stringify({ id, method, params }) + '\n')
    send(0, 'hello', { protocol: CLI_PROTOCOL }); send(1, 'models'); await tick()
    stopping = true
    send(2, 'models'); await tick()
    expect(calls).toBe(1)
    expect(lines.find(m => m.id === 2)?.error.code).toBe('unavailable')
    stream.destroy()
  })
  it('requires hello, negotiates protocol, recovers from malformed JSON and validates before dispatch', async () => {
    let calls = 0
    const c = connection(standin({ models: async () => { calls++; return { speech: [], notes: [] } } }))
    c.send(1, 'models'); c.send(2, 'hello', { protocol: 500 }); c.raw('{\n'); c.hello()
    c.send(3, 'models', { extra: true }); c.send(4, 'ask', { question: 'x'.repeat(4001) })
    c.send(5, 'retranscribe', { id: 'meeting', wait: 'yes' }); c.send(6, 'ask', { question: 'Ship?', meetings: Array(41).fill('m') })
    c.send(7, 'summarize', { id: 'x'.repeat(201), wait: true }); c.send(8, 'unknown'); c.send(9, 'models'); c.send(10, 'activity', { id: 'unexpected' }); c.send(11, 'activity')
    await tick()
    expect(c.lines.filter(m => m.error).map(m => m.error.code)).toEqual(['bad-request', 'protocol', 'bad-request', 'bad-request', 'bad-request', 'bad-request', 'bad-request', 'bad-request', 'unknown-method', 'bad-request'])
    expect(c.lines.find(m => m.id === null)?.error.code).toBe('bad-request')
    expect(c.lines.find(m => m.id === 0)?.result.protocol).toBe(CLI_PROTOCOL)
    expect(c.lines.find(m => m.id === 9)?.result).toEqual({ speech: [], notes: [] })
    expect(c.lines.find(m => m.id === 11)?.result).toEqual({ meetings: [] })
    expect(calls).toBe(1)
    c.stream.destroy()
  })

  it('runs requests concurrently, emits before results, maps failures and aborts disconnected work', async () => {
    let release!: () => void, signal!: AbortSignal
    const c = connection(standin({
      ask: async (_p, emit, stop) => { signal = stop; emit({ type: 'token', text: 'Ship' }); await new Promise<void>(resolve => { release = resolve }); return { answer: 'Ship', sources: [] } },
      summarize: async () => { throw new CliFailure('busy', 'Meeting is writing') },
    }))
    c.hello(); c.send(1, 'ask', { question: 'When?' }); c.send(2, 'models'); c.send(3, 'summarize', { id: 'meeting', wait: true })
    await tick()
    expect(c.lines.find(m => m.id === 1)?.event).toEqual({ type: 'token', text: 'Ship' })
    expect(c.lines.find(m => m.id === 2)?.result).toBeDefined()
    expect(c.lines.find(m => m.id === 3)?.error.code).toBe('busy')
    expect(c.lines.some(m => m.id === 1 && m.result)).toBe(false)
    c.stream.destroy(); await tick()
    expect(signal.aborted).toBe(true)
    release(); await tick()
    expect(c.lines.some(m => m.id === 1 && m.result)).toBe(false)
  })

  it('returns unexpected failures and rejects duplicate running ids', async () => {
    const c = connection(standin({ ask: async () => { throw new Error('Engine stopped') } }))
    c.hello(); c.send(1, 'ask', { question: 'When?' }); c.send(1, 'models')
    await tick()
    expect(c.lines.filter(m => m.id === 1).map(m => m.error.code)).toEqual(['bad-request', 'failed'])
    c.stream.destroy()
  })

  it('returns one clear error when a saved response exceeds the protocol limit', async () => {
    const c = connection(standin({ summarize: async (_p, emit) => { emit({ type: 'text', text: 'a'.repeat(CLI_MAX_LINE) }); return { state: 'done', model: 'local:model', summary: 'a'.repeat(CLI_MAX_LINE) } } }))
    c.hello(); c.send(1, 'summarize', { id: 'meeting', wait: true })
    await tick()
    expect(c.lines.filter(message => message.id === 1)).toMatchObject([{ error: { code: 'failed' } }])
    c.stream.destroy()
  })

  it('closes oversized lines, including multibyte text and a trailing oversized partial line', async () => {
    for (const raw of ['a'.repeat(CLI_MAX_LINE + 1), 'é'.repeat(CLI_MAX_LINE / 2 + 1), '{}\n' + 'a'.repeat(CLI_MAX_LINE + 1), 'a'.repeat(CLI_MAX_LINE + 1) + '\n']) {
      const c = connection(); c.raw(raw); await tick(); expect(c.stream.destroyed).toBe(true)
    }
  })
})
