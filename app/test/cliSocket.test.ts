import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createConnection } from 'node:net'
import { CLI_MAX_LINE, CLI_PROTOCOL, CLI_SOCKET, CLI_PIPE_FILE } from '../src/shared/cliProtocol'
import { AppClient } from '../src/cli/appClient'
import { serveCli, CliFailure, type CliApp } from '../src/main/cli/server'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close() })
it('replaces a stale file, restricts access, and serves independent real clients', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yogurt-cli-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const address = process.platform === 'win32' ? `\\\\.\\pipe\\yogurt-cli-test-${process.pid}-${Date.now()}` : join(dir, CLI_SOCKET)
  if (process.platform === 'win32') writeFileSync(join(dir, CLI_PIPE_FILE), address)
  else writeFileSync(address, 'stale')
  const app: CliApp = { activity: async () => ({ meetings: [] }), models: async () => ({ speech: [], notes: [] }), retranscribe: async () => ({ state: 'queued', model: 'speech' }), summarize: async () => { throw new CliFailure('busy', 'Writing') }, ask: async (_p, emit) => { emit({ type: 'token', text: 'Tuesday' }); return { answer: 'Tuesday', sources: [] } } }
  const counts: number[] = []
  const server = await serveCli(address, app, { version: 'test', quiet: () => true, clients: n => counts.push(n) }); cleanups.push(() => server.close())
  if (process.platform !== 'win32') expect(statSync(address).mode & 0o777).toBe(0o600)
  const a = await AppClient.connect(dir), b = await AppClient.connect(dir)
  expect(a.hello.quiet).toBe(true)
  expect(counts).toEqual([1, 2])
  cleanups.push(() => { a.close(); b.close() })
  const events: string[] = []
  const [answer, models] = await Promise.all([a.request('ask', { question: 'When?' }, e => events.push(e.text)), b.request('models', {})])
  expect(await a.request('activity', {})).toEqual({ meetings: [] })
  expect(answer.answer).toBe('Tuesday'); expect(events).toEqual(['Tuesday']); expect(models.notes).toEqual([])
  await expect(a.request('summarize', { id: 'meeting', wait: true })).rejects.toBeDefined()
  a.close(); b.close()
  await vi.waitFor(() => expect(counts.at(-1)).toBe(0))
  const socket = createConnection(address)
  cleanups.push(() => { socket.destroy() })
  await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject) })
  const closed = new Promise<void>(resolve => socket.once('close', () => resolve()))
  socket.on('error', () => {})
  socket.write(JSON.stringify({ id: 1, method: 'hello', params: { protocol: CLI_PROTOCOL } }) + '\n' + 'a'.repeat(CLI_MAX_LINE + 1))
  socket.resume()
  await closed
})
