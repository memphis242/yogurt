import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type Server, type Socket } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AppClient, errorStatus } from '../src/cli/appClient'
import { CLI_PROTOCOL } from '../src/shared/cliProtocol'

const servers: Server[] = [], clients: AppClient[] = [], dirs: string[] = [], sockets: Socket[] = []
afterEach(async () => {
  clients.splice(0).forEach(c => c.close())
  sockets.splice(0).forEach(s => s.destroy())
  await Promise.all(servers.splice(0).map(s => new Promise<void>(resolve => s.close(() => resolve()))))
  dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true }))
})
async function rig(handle: (request: { id: number; method: string; params: Record<string, unknown> }, socket: Socket) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'yogurt-cli-socket-')); dirs.push(dir)
  const server = createServer(socket => {
    sockets.push(socket)
    let buffer = ''
    socket.on('data', data => {
      buffer += data.toString()
      for (;;) {
        const at = buffer.indexOf('\n'); if (at < 0) break
        const line = buffer.slice(0, at); buffer = buffer.slice(at + 1)
        handle(JSON.parse(line), socket)
      }
    })
  })
  servers.push(server)
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(join(dir, 'cli.sock'), resolve) })
  return dir
}
const hello = (id: number) => JSON.stringify({ id, result: { protocol: CLI_PROTOCOL, version: '0.3.123', pid: 123 } }) + '\n'
describe('CLI app client', () => {
  it('says hello first, reads split UTF-8 messages, receives events and a final result', async () => {
    const methods: string[] = []
    const dir = await rig((req, socket) => {
      methods.push(req.method)
      if (req.method === 'hello') { expect(req.params.protocol).toBe(CLI_PROTOCOL); socket.write(hello(req.id)); return }
      const bytes = Buffer.from(JSON.stringify({ id: req.id, event: { type: 'token', text: 'Café' } }) + '\n' + JSON.stringify({ id: req.id, result: { answer: 'Café', sources: [] } }) + '\n')
      const split = bytes.indexOf(Buffer.from('é')) + 1
      socket.write(bytes.subarray(0, split)); setTimeout(() => socket.write(bytes.subarray(split)), 5)
    })
    const client = await AppClient.connect(dir); clients.push(client)
    const events: unknown[] = []
    const result = await client.request('ask', { question: 'where?' }, e => events.push(e))
    expect(methods).toEqual(['hello', 'ask'])
    expect(events).toEqual([{ type: 'token', text: 'Café' }])
    expect(result.answer).toBe('Café')
  })
  it('rejects protocol mismatches and maps app errors', async () => {
    const mismatch = await rig((req, s) => s.write(JSON.stringify({ id: req.id, result: { protocol: 999, version: 'future', pid: 12 } }) + '\n'))
    await expect(AppClient.connect(mismatch)).rejects.toMatchObject({ status: 2 })
    const dir = await rig((req, s) => s.write(req.method === 'hello' ? hello(req.id) : JSON.stringify({ id: req.id, error: { code: 'busy', message: 'Recording this meeting' } }) + '\n'))
    const client = await AppClient.connect(dir); clients.push(client)
    await expect(client.request('summarize', { id: 'meeting', wait: true })).rejects.toMatchObject({ status: 5 })
    expect(['bad-request', 'protocol', 'not-found', 'busy', 'unavailable', 'failed', 'stopped'].map(code => errorStatus(code as Parameters<typeof errorStatus>[0]))).toEqual([2, 2, 3, 5, 5, 1, 5])
  })
  it('handles missing listeners, malformed responses, hello timeouts and cancellation', async () => {
    const missing = mkdtempSync(join(tmpdir(), 'yogurt-cli-absent-')); dirs.push(missing)
    await expect(AppClient.connect(missing)).rejects.toMatchObject({ status: 4 })
    const malformed = await rig((_req, s) => s.write('{"id":1,"result":{"protocol":"bad"}}\n'))
    await expect(AppClient.connect(malformed)).rejects.toMatchObject({ status: 1 })
    const hanging = await rig(() => {})
    await expect(AppClient.connect(hanging, { timeoutMs: 20 })).rejects.toMatchObject({ status: 5 })
    const dir = await rig((req, s) => { if (req.method === 'hello') s.write(hello(req.id)) })
    const abort = new AbortController(), client = await AppClient.connect(dir, { signal: abort.signal }); clients.push(client)
    const result = client.request('ask', { question: 'test' })
    abort.abort()
    await expect(result).rejects.toMatchObject({ status: 130 })
  })
})

it('rejects malformed live activity returned over the socket', async () => {
  const dir = await rig((req, s) => s.write(req.method === 'hello' ? hello(req.id) : JSON.stringify({ id: req.id, result: { meetings: [{ id: 'meeting', transcription: { state: 'transcribing', ms: -1, ofMs: 1000, model: 'small' } }] } }) + '\n'))
  const client = await AppClient.connect(dir); clients.push(client)
  await expect(client.request('activity', {})).rejects.toMatchObject({ status: 1 })
})
