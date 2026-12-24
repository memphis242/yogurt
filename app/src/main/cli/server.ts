import { chmodSync, existsSync, unlinkSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { CLI_MAX_LINE, CLI_PROTOCOL, type CliErrorCode, type CliMethods, type CliMethod, type CliRequest } from '../../shared/cliProtocol'

export class CliFailure extends Error {
  constructor(readonly code: CliErrorCode, message: string) { super(message); this.name = 'CliFailure' }
}
export type CliApp = { [M in Exclude<CliMethod, 'hello'>]: (params: CliMethods[M]['params'], emit: (event: CliMethods[M]['event']) => void, signal: AbortSignal) => Promise<CliMethods[M]['result']> }
type Options = { version: string; pid?: number; quiet?: () => boolean; clients?: (n: number) => void; log?: (error: unknown) => void
  /** Yogurt is on its way out: what it starts now would never run */
  stopping?: () => boolean }
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const bad = (message: string): never => { throw new CliFailure('bad-request', message) }
const keys = (value: Record<string, unknown>, allowed: string[]) => { if (Object.keys(value).some(k => !allowed.includes(k))) bad('Remove unknown request fields.') }
const string = (value: unknown, name: string, max = 200, empty = false) => {
  if (typeof value !== 'string' || (!empty && !value.trim()) || value.length > max) bad(`${name} must be ${empty ? 'a string' : 'a nonempty string'} of at most ${max} characters.`)
}
export function checkRequest(value: unknown): CliRequest {
  if (!object(value)) return bad('Send a JSON request object.')
  keys(value, ['id', 'method', 'params'])
  if (!Number.isSafeInteger(value.id)) bad('id must be a safe integer.')
  if (typeof value.method !== 'string') bad('method must be a string.')
  if (!object(value.params)) return bad('params must be an object.')
  const p = value.params
  switch (value.method) {
    case 'hello': keys(p, ['protocol']); if (!Number.isSafeInteger(p.protocol)) bad('protocol must be an integer.'); break
    case 'activity': case 'models': keys(p, []); break
    case 'retranscribe': case 'summarize': {
      keys(p, value.method === 'retranscribe' ? ['id', 'model', 'language', 'wait'] : ['id', 'model', 'instruction', 'wait'])
      string(p.id, 'Meeting id')
      if (typeof p.wait !== 'boolean') bad('wait must be a boolean.')
      if (p.model !== undefined) string(p.model, 'Model')
      if (p.language !== undefined) string(p.language, 'Language')
      if (p.instruction !== undefined) string(p.instruction, 'Instruction', 4000, true)
      break
    }
    case 'ask':
      keys(p, ['question', 'folder', 'meetings']); string(p.question, 'Question', 4000)
      if (p.folder !== undefined) string(p.folder, 'Folder id')
      if (p.meetings !== undefined) {
        if (!Array.isArray(p.meetings) || p.meetings.length > 40) bad('meetings must be an array of at most 40 meeting ids.')
        for (const id of p.meetings as unknown[]) string(id, 'Meeting id')
      }
      break
    default: throw new CliFailure('unknown-method', 'Unknown method. Use hello, activity, models, retranscribe, summarize or ask.')
  }
  return value as CliRequest
}

/** Each connection owns its requests; queued app jobs survive a disconnected waiter. */
export function handleCliConnection(stream: Duplex, app: CliApp, o: Options) {
  const pending = new Map<number, AbortController>()
  let buffer = '', greeted = false, closed = false
  const send = (value: object) => {
    const line = JSON.stringify(value)
    if (Buffer.byteLength(line) > CLI_MAX_LINE) return false
    if (!closed && !stream.destroyed) stream.write(line + '\n')
    return true
  }
  const failure = (id: number | null, error: unknown) => {
    if (!(error instanceof CliFailure)) (o.log ?? console.error)(error)
    send({ id, error: { code: error instanceof CliFailure ? error.code : 'failed', message: (error instanceof Error ? error.message : String(error)).slice(0, 4000) } })
  }
  const receive = (line: string) => {
    let id: number | null = null
    try {
      let value: unknown
      try { value = JSON.parse(line) } catch { return failure(null, new CliFailure('bad-request', 'Send valid JSON, one request per line.')) }
      if (object(value) && Number.isSafeInteger(value.id)) id = value.id as number
      const request = checkRequest(value)
      if (pending.has(request.id)) bad('This request id is already running. Use a different id.')
      if (request.method === 'hello') {
        if (request.params.protocol !== CLI_PROTOCOL) throw new CliFailure('protocol', `The CLI speaks protocol ${request.params.protocol}; this desktop app speaks protocol ${CLI_PROTOCOL}.`)
        greeted = true
        send({ id, result: { protocol: CLI_PROTOCOL, version: o.version, pid: o.pid ?? process.pid, quiet: o.quiet?.() ?? false } })
        return
      }
      if (!greeted) bad('Send hello with the protocol number before other requests.')
      if (o.stopping?.()) throw new CliFailure('unavailable', 'Yogurt is quitting. Run the command again in a moment.')
      const abort = new AbortController()
      pending.set(request.id, abort)
      const run = <M extends Exclude<CliMethod, 'hello'>>(method: M, params: CliMethods[M]['params']) => app[method](params, event => send({ id, event }), abort.signal)
      void Promise.resolve().then(() => { abort.signal.throwIfAborted(); return run(request.method, request.params) }).then(result => { if (!send({ id, result })) throw new CliFailure('failed', 'The response is too large for the CLI connection. Open this meeting or the model list in Yogurt.') }).catch(error => failure(id, error)).finally(() => pending.delete(request.id))
    } catch (error) { failure(id, error) }
  }
  stream.setEncoding('utf8')
  stream.on('data', (chunk: string) => {
    buffer += chunk
    let end: number
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1)
      if (Buffer.byteLength(line) > CLI_MAX_LINE) { stream.destroy(); return }
      receive(line)
    }
    if (Buffer.byteLength(buffer) > CLI_MAX_LINE) stream.destroy()
  })
  const close = () => { closed = true; for (const abort of pending.values()) abort.abort(); pending.clear() }
  stream.on('end', () => { close(); stream.end() })
  stream.on('close', close)
  stream.on('error', close)
}

export async function serveCli(address: string, app: CliApp, o: Options) {
  const sockets = new Set<Socket>()
  const server = createServer(socket => {
    sockets.add(socket); o.clients?.(sockets.size)
    socket.once('close', () => { sockets.delete(socket); o.clients?.(sockets.size) })
    handleCliConnection(socket, app, o)
  })
  const pipe = address.startsWith('\\\\.\\pipe\\')
  if (!pipe && existsSync(address)) unlinkSync(address)
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(address, () => { server.off('error', reject); resolve() }) })
  try { if (!pipe) chmodSync(address, 0o600) }
  catch (error) { server.close(); throw error }
  return { close: () => new Promise<void>(resolve => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()) }) }
}
