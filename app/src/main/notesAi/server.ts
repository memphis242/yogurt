import type { Llm } from '../notes/enhance'
import { NotesAiError, notesAiFailed } from './error'

/**
 * An OpenAI-compatible server writes the notes: Ollama or LM Studio on this computer, or one the person typed the
 * address of. Streaming chat completions; a key, when there is one, goes only to the address it was saved with.
 */

/** a server that sends nothing for this long while answering has stopped (a big model loading can take minutes) */
const IDLE_MS = 5 * 60_000
/** the model list answers quickly or not at all: it is only for the picker */
const LIST_MS = 3000

type Server = { url: string; key?: string; name: string }

const headers = (key?: string): Record<string, string> => ({ 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) })

/** the reason a server gives in its error body, else its status */
async function reason(res: Response): Promise<string> {
  const text = await res.text().catch(() => '')
  try { const j = JSON.parse(text); return String(j?.error?.message ?? j?.error ?? j?.message ?? text) } catch { return text.trim() || `HTTP ${res.status}` }
}

async function refused(res: Response, name: string, model?: string): Promise<Error> {
  if (res.status === 401 || res.status === 403) return notesAiFailed.key(name)
  const why = await reason(res)
  if (model && (res.status === 404 || /model/i.test(why) && /not (found|exist|loaded)|no such/i.test(why))) return notesAiFailed.model(name, model)
  return notesAiFailed.answer(name, why)
}

/** Some reasoning models think aloud in the answer, between <think> tags: that part is never shown or kept. */
export function withoutThinking() {
  let inside = false, pending = ''
  return (chunk: string, end = false): string => {
    pending += chunk
    let out = ''
    for (;;) {
      const tag = inside ? '</think>' : '<think>'
      const at = pending.indexOf(tag)
      if (at >= 0) { if (!inside) out += pending.slice(0, at); pending = pending.slice(at + tag.length); inside = !inside; continue }
      // the start of a tag may be at the end: keep it until the next piece says
      let keep = 0
      if (!end) for (let k = Math.min(tag.length - 1, pending.length); k > 0; k--) if (tag.startsWith(pending.slice(-k))) { keep = k; break }
      if (!inside) out += pending.slice(0, pending.length - keep)
      pending = pending.slice(pending.length - keep)
      return out
    }
  }
}

export function serverLlm(o: Server & { model: string; signal?: AbortSignal; idleMs?: number }): Pick<Llm, 'chat'> {
  return {
    async chat(prompt, onToken, opts) {
      const messages = [...(opts?.before ?? []).map((content, i) => ({ role: i % 2 ? 'assistant' : 'user', content })), { role: 'user', content: prompt }]
      // no max_tokens: a reasoning model spends it thinking and answers nothing; no temperature: some servers refuse one
      const body = JSON.stringify({ model: o.model, messages, stream: true })
      const stalled = new AbortController()
      let timer: NodeJS.Timeout | undefined
      const alive = () => { clearTimeout(timer); timer = setTimeout(() => stalled.abort(), o.idleMs ?? IDLE_MS) }
      const signal = AbortSignal.any([stalled.signal, ...(o.signal ? [o.signal] : [])])
      let text = ''
      const shown = withoutThinking()
      const add = (piece: string) => { if (piece) { text += piece; onToken(piece) } }
      try {
        alive()
        const res = await fetch(`${o.url}/chat/completions`, { method: 'POST', headers: headers(o.key), body, signal })
        if (!res.ok) throw await refused(res, o.name, o.model)
        const decoder = new TextDecoder()
        let buffer = ''
        for await (const bytes of res.body as unknown as AsyncIterable<Uint8Array>) {
          alive()
          buffer += decoder.decode(bytes, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() ?? ''
          for (const line of lines) {
            const data = line.match(/^data:\s*(.*)$/)?.[1]?.trim()
            if (!data || data === '[DONE]') continue
            let event
            try { event = JSON.parse(data) } catch { continue }
            if (event.error) throw notesAiFailed.answer(o.name, String(event.error.message ?? event.error))
            // reasoning and reasoning_content are thinking: never shown
            add(shown(event.choices?.[0]?.delta?.content ?? ''))
          }
        }
        add(shown('', true))
        return text
      } catch (e) {
        // stopped by the job: what was written stands, as with this computer's model
        if (o.signal?.aborted) return text
        if (stalled.signal.aborted) throw notesAiFailed.stalled(o.name)
        if (e instanceof NotesAiError) throw e
        // the connection dropped: before any word, the server isn't there; after, it stopped partway
        throw text ? notesAiFailed.stalled(o.name) : notesAiFailed.unreachable(o.name)
      } finally { clearTimeout(timer) }
    },
  }
}

/** the models a server has, for the picker; ones that only embed text can't write notes */
export async function serverModels(url: string, o: Omit<Server, 'url'> & { timeoutMs?: number }): Promise<string[]> {
  let res: Response
  try { res = await fetch(`${url}/models`, { headers: headers(o.key), signal: AbortSignal.timeout(o.timeoutMs ?? LIST_MS) }) } catch { throw notesAiFailed.unreachable(o.name) }
  if (!res.ok) throw await refused(res, o.name)
  const list = (await res.json().catch(() => null))?.data
  return Array.isArray(list) ? list.map((m: { id?: unknown }) => String(m.id ?? '')).filter((id) => id && !/embed/i.test(id)) : []
}
