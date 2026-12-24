import { createConnection, type Socket } from 'node:net'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { TextDecoder } from 'node:util'
import { CLI_MAX_LINE, CLI_PIPE_FILE, CLI_PROTOCOL, CLI_SOCKET, type CliErrorCode, type CliMethod, type CliMethods } from '../shared/cliProtocol'
import { CliError } from './errors'

export const errorStatus = (code: CliErrorCode): number => {
  switch (code) {
    case 'bad-request': case 'unknown-method': case 'protocol': return 2
    case 'not-found': return 3
    case 'busy': case 'unavailable': case 'stopped': return 5
    default: return 1
  }
}
const offline = () => new CliError('Yogurt is not running. Its job commands start it automatically.', 4)
/** the connection went away under a request: what that means for the job, and what to do */
export function connectionLost(method?: CliMethod, why?: string): CliError {
  const next: Partial<Record<CliMethod, string>> = {
    retranscribe: 'A transcription that had started carries on when Yogurt next runs: see yogurt show for where it stands.',
    summarize: 'The summary was not written: run yogurt summarize again.',
    ask: 'Run yogurt ask again.',
  }
  return new CliError(`Yogurt closed before replying${why ? ` (${why})` : ''}: it quit, or the desktop app was opened in its place. ${method && next[method] || 'Run the command again.'}`)
}
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const str = (value: unknown): value is string => typeof value === 'string'
const num = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
export function validResult(method: CliMethod, value: unknown): boolean {
  if (!object(value)) return false
  switch (method) {
    case 'hello': return num(value.protocol) && str(value.version) && num(value.pid) && (value.quiet === undefined || typeof value.quiet === 'boolean')
    case 'activity': return Array.isArray(value.meetings) && value.meetings.every(m => object(m) && str(m.id) && !!m.id.trim() && (m.transcription !== undefined || m.summary !== undefined)
      && (m.transcription === undefined || object(m.transcription) && ['preparing', 'queued', 'transcribing', 'waiting-model', 'waiting-recording'].includes(String(m.transcription.state)) && (m.transcription.ms === null || num(m.transcription.ms) && m.transcription.ms >= 0) && num(m.transcription.ofMs) && m.transcription.ofMs >= 0 && (m.transcription.model === null || str(m.transcription.model)))
      && (m.summary === undefined || object(m.summary) && ['waiting', 'loading', 'writing'].includes(String(m.summary.state))))
    case 'models': return Array.isArray(value.speech) && value.speech.every(m => object(m) && str(m.id) && str(m.name) && ['whisper', 'parakeet'].includes(String(m.engine)) && typeof m.installed === 'boolean' && num(m.bytes)) && Array.isArray(value.notes) && value.notes.every(m => object(m) && str(m.spec) && str(m.name) && ['local', 'claude', 'codex', 'ollama', 'lmstudio', 'server'].includes(String(m.kind)) && typeof m.installed === 'boolean')
    case 'retranscribe': case 'summarize': return ['queued', 'done', 'stopped', 'error'].includes(String(value.state)) && str(value.model) && (value.summary === undefined || str(value.summary)) && (value.lines === undefined || num(value.lines))
    case 'ask': return str(value.answer) && Array.isArray(value.sources) && value.sources.every(s => object(s) && num(s.n) && str(s.meetingId) && str(s.title) && num(s.startedAt) && (s.atMs === null || num(s.atMs)))
  }
}
function validEvent(method: CliMethod, value: unknown): boolean {
  if (!object(value)) return false
  switch (method) {
    case 'ask': return value.type === 'token' && str(value.text)
    case 'summarize': return value.type === 'text' && str(value.text) || value.type === 'state' && ['waiting', 'loading', 'writing'].includes(String(value.state))
    case 'retranscribe': return value.type === 'download' && str(value.model) && num(value.fraction) && value.fraction >= 0 && value.fraction <= 1 || value.type === 'progress' && num(value.ms) && num(value.ofMs) && value.ms >= 0 && value.ofMs >= 0 || value.type === 'state' && ['manual', 'preparing', 'queued', 'transcribing', 'waiting-model', 'waiting-recording', 'stopped', 'error', 'done'].includes(String(value.state))
    default: return false
  }
}
type Pending = { method: CliMethod; resolve: (value: unknown) => void; reject: (error: Error) => void; event?: (event: unknown) => void }
export class AppClient {
  private pending: Pending | undefined
  private id = 0
  private buffer = ''
  private decoder = new TextDecoder('utf-8', { fatal: true })
  private closed = false
  private constructor(private socket: Socket) {
    socket.on('data', data => {
      try {
        this.buffer += this.decoder.decode(data, { stream: true })
        for (;;) {
          const end = this.buffer.indexOf('\n')
          if (end < 0) break
          const line = this.buffer.slice(0, end); this.buffer = this.buffer.slice(end + 1)
          if (Buffer.byteLength(line) > CLI_MAX_LINE) throw new Error('Desktop app sent an oversized message')
          this.receive(JSON.parse(line))
        }
        if (Buffer.byteLength(this.buffer) > CLI_MAX_LINE) throw new Error('Desktop app sent an oversized message')
      } catch (error) { this.fail(new CliError(`Invalid response from Yogurt: ${(error as Error).message}`)) }
    })
    socket.on('error', error => this.fail(connectionLost(this.pending?.method, error.message)))
    socket.on('close', () => { this.closed = true; this.fail(connectionLost(this.pending?.method)) })
  }
  static async connect(profile: string, options: { platform?: string; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<AppClient> {
    let path: string
    try {
      path = options.platform === 'win32' || !options.platform && process.platform === 'win32' ? readFileSync(join(profile, CLI_PIPE_FILE), 'utf8').trim() : join(profile, CLI_SOCKET)
      if (!path || ((options.platform ?? process.platform) === 'win32' && !path.startsWith('\\\\.\\pipe\\'))) throw new CliError('Invalid cli.pipe file. Restart the Yogurt desktop app.')
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw offline(); throw error }
    if ((options.platform ?? process.platform) !== 'win32' && !existsSync(path)) throw offline()
    const socket = await new Promise<Socket>((resolve, reject) => {
      const s = createConnection(path)
      const timer = setTimeout(() => { s.destroy(); reject(new CliError('Yogurt did not accept the connection. Restart the desktop app.', 5)) }, options.timeoutMs ?? 3000)
      s.once('error', error => { clearTimeout(timer); reject(['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code || '') ? offline() : new CliError(`Cannot connect to Yogurt: ${error.message}`)) })
      s.once('connect', () => { clearTimeout(timer); resolve(s) })
    })
    const client = new AppClient(socket)
    const abort = () => client.close(new CliError('Interrupted.', 130))
    options.signal?.addEventListener('abort', abort, { once: true })
    socket.once('close', () => options.signal?.removeEventListener('abort', abort))
    const timer = setTimeout(() => client.close(new CliError('Yogurt did not answer hello. Restart the desktop app.', 5)), options.timeoutMs ?? 3000)
    try {
      if (options.signal?.aborted) throw new CliError('Interrupted.', 130)
      const hello = await client.request('hello', { protocol: CLI_PROTOCOL })
      if (hello.protocol !== CLI_PROTOCOL) throw new CliError(`Protocol mismatch (CLI ${CLI_PROTOCOL}, desktop ${hello.protocol}). Update ${hello.protocol > CLI_PROTOCOL ? 'this CLI' : 'the desktop app'}.`, 2)
      client.hello = hello
      return client
    } catch (error) { client.close(); throw error } finally { clearTimeout(timer) }
  }
  hello!: CliMethods['hello']['result']
  request<M extends CliMethod>(method: M, params: CliMethods[M]['params'], event?: (event: CliMethods[M]['event']) => void): Promise<CliMethods[M]['result']> {
    if (this.closed) return Promise.reject(new CliError('The Yogurt connection is closed.'))
    if (this.pending) return Promise.reject(new CliError('A request is already waiting.'))
    return new Promise((resolve, reject) => {
      this.pending = { method, resolve: value => resolve(value as CliMethods[M]['result']), reject, event: event as ((value: unknown) => void) | undefined }
      this.socket.write(JSON.stringify({ id: ++this.id, method, params }) + '\n')
    })
  }
  private receive(message: unknown) {
    if (!object(message) || message.id !== this.id && !(message.id === null && 'error' in message) || !this.pending) throw new Error('Unexpected message id')
    const pending = this.pending
    if ('error' in message) {
      const e = message.error
      const codes: CliErrorCode[] = ['bad-request', 'unknown-method', 'protocol', 'not-found', 'busy', 'unavailable', 'failed', 'stopped']
      if (!object(e) || !str(e.message) || !codes.includes(e.code as CliErrorCode)) throw new Error('Invalid error message')
      this.pending = undefined
      pending.reject(new CliError(e.code === 'protocol' ? `${e.message}. Update the CLI and desktop app to matching versions.` : e.message, errorStatus(e.code as CliErrorCode)))
    } else if ('result' in message) {
      if (!validResult(pending.method, message.result)) throw new Error('Invalid result')
      this.pending = undefined; pending.resolve(message.result)
    } else if ('event' in message && validEvent(pending.method, message.event)) pending.event?.(message.event)
    else throw new Error('Invalid event')
  }
  private fail(error: Error) { const pending = this.pending; this.pending = undefined; pending?.reject(error); this.socket.destroy() }
  close(error = new CliError('Connection closed.')) { this.closed = true; this.fail(error) }
}
