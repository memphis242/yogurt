import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { serverLlm, serverModels } from '../src/main/notesAi/server'
import { NotesAiError } from '../src/main/notesAi/error'

// A stand-in OpenAI-compatible server on 127.0.0.1: what Ollama, LM Studio and others answer
const servers: Server[] = []
afterEach(() => servers.splice(0).forEach((s) => { s.closeAllConnections(); s.close() }))
type Seen = { path: string; auth?: string; body: any }
async function serve(handler: (req: IncomingMessage, res: ServerResponse, seen: Seen) => void) {
  const seen: Seen[] = []
  const s = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => { const one = { path: req.url ?? '', auth: req.headers.authorization, body: raw ? JSON.parse(raw) : undefined }; seen.push(one); handler(req, res, one) })
  })
  servers.push(s)
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}/v1`, seen }
}
const sse = (res: ServerResponse, deltas: object[], end = true) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const d of deltas) res.write(`data: ${JSON.stringify({ choices: [{ delta: d }] })}\n\n`)
  if (end) res.end('data: [DONE]\n\n')
}

describe('an OpenAI-compatible server', () => {
  it('streams the answer, with earlier turns as messages and the key as a bearer token', async () => {
    const { url, seen } = await serve((_q, res) => sse(res, [{ role: 'assistant' }, { content: 'We ship ' }, { content: 'Tuesday.' }]))
    const tokens: string[] = []
    const llm = serverLlm({ url, model: 'qwen3', key: 'sk-test', name: 'Ollama' })
    expect(await llm.chat('Notes?', (t) => tokens.push(t), { before: ['Earlier?', 'Yes.'] })).toBe('We ship Tuesday.')
    expect(tokens).toEqual(['We ship ', 'Tuesday.'])
    expect(seen[0].path).toBe('/v1/chat/completions')
    expect(seen[0].auth).toBe('Bearer sk-test')
    expect(seen[0].body).toMatchObject({ model: 'qwen3', stream: true, messages: [{ role: 'user', content: 'Earlier?' }, { role: 'assistant', content: 'Yes.' }, { role: 'user', content: 'Notes?' }] })
    // a token cap would be spent thinking by a reasoning model, and some servers refuse a temperature: neither is sent
    expect(seen[0].body).not.toHaveProperty('max_tokens')
    expect(seen[0].body).not.toHaveProperty('temperature')
  })

  it('sends no key when there is none', async () => {
    const { url, seen } = await serve((_q, res) => sse(res, [{ content: 'ok' }]))
    await serverLlm({ url, model: 'm', name: 'LM Studio' }).chat('hi', () => {})
    expect(seen[0].auth).toBeUndefined()
  })

  it('a reasoning model’s thinking is never shown or kept: its own field, or <think> in the text', async () => {
    const { url } = await serve((_q, res) => sse(res, [{ reasoning_content: 'hmm' }, { reasoning: 'let me see' }, { content: '<thi' }, { content: 'nk>plan it</th' }, { content: 'ink>\n\nThe ' }, { content: 'answer.' }]))
    const tokens: string[] = []
    expect(await serverLlm({ url, model: 'm', name: 'Ollama' }).chat('hi', (t) => tokens.push(t))).toBe('\n\nThe answer.')
    expect(tokens.join('')).toBe('\n\nThe answer.')
  })

  it('a stop ends the answer quietly with what was written, as this computer’s model does', async () => {
    const ac = new AbortController()
    const { url } = await serve((_q, res) => sse(res, [{ content: 'Half ' }], false))
    const llm = serverLlm({ url, model: 'm', name: 'Ollama', signal: ac.signal })
    expect(await llm.chat('hi', () => ac.abort())).toBe('Half ')
  })

  it('says in plain words what went wrong', async () => {
    const plain = async (p: Promise<unknown>) => { const e = await p.catch((x) => x); expect(e).toBeInstanceOf(NotesAiError); return (e as Error).message }
    const closed = await serve(() => {}); servers.pop()!.close()
    expect(await plain(serverLlm({ url: closed.url, model: 'm', name: 'Ollama' }).chat('hi', () => {}))).toBe('Yogurt couldn’t reach Ollama. Check that it’s running.')
    const denied = await serve((_q, res) => { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":{"message":"bad key"}}') })
    expect(await plain(serverLlm({ url: denied.url, model: 'm', name: 'example.com' }).chat('hi', () => {}))).toBe('example.com didn’t accept the key.')
    const missing = await serve((_q, res) => { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":{"message":"model \\"llama9\\" not found, try pulling it first"}}') })
    expect(await plain(serverLlm({ url: missing.url, model: 'llama9', name: 'Ollama' }).chat('hi', () => {}))).toBe('Ollama doesn’t have the model “llama9”.')
    const broken = await serve((_q, res) => { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"error":{"message":"out of memory"}}') })
    expect(await plain(serverLlm({ url: broken.url, model: 'm', name: 'Ollama' }).chat('hi', () => {}))).toBe('Ollama couldn’t answer: out of memory')
    const midway = await serve((_q, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(`data: ${JSON.stringify({ error: { message: 'context too long' } })}\n\n`); res.end() })
    expect(await plain(serverLlm({ url: midway.url, model: 'm', name: 'Ollama' }).chat('hi', () => {}))).toBe('Ollama couldn’t answer: context too long')
  })

  it('a server that stops sending partway is an error, never a silent half answer', async () => {
    const { url } = await serve((_q, res) => sse(res, [{ content: 'Half ' }], false))
    await expect(serverLlm({ url, model: 'm', name: 'Ollama', idleMs: 100 }).chat('hi', () => {})).rejects.toThrow('Ollama stopped answering.')
  })

  it('lists the models a server has, leaving out ones that only embed', async () => {
    const { url, seen } = await serve((_q, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'qwen3:8b' }, { id: 'nomic-embed-text' }, { id: 'gemma3' }] })) })
    expect(await serverModels(url, { key: 'k', name: 'Ollama' })).toEqual(['qwen3:8b', 'gemma3'])
    expect(seen[0]).toMatchObject({ path: '/v1/models', auth: 'Bearer k' })
  })
})
