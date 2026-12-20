import { createHash } from 'node:crypto'
import type { Engine } from '../engine'
import { docText, FORMAT_VERSION, GEMMA_FORMAT, queryText, toVector, type EmbeddingFormat } from './vectors'

/**
 * The embedding model as the library needs it, once it is downloaded: in an engine process of its own (index.ts), so a
 * search never waits for the notes model. model() names what made a vector: the model, the dims kept and a hash of the
 * prompts, the length cut and FORMAT_VERSION, so a new model or new prompts mean new vectors. format: how the model wants its texts
 * (the catalog's in the app; EmbeddingGemma's when not given).
 */
export function createEmbedder(o: { engine: Pick<Engine, 'embed' | 'unloadEmbed'>; modelPath: () => string | undefined; id: string; dims: number; format?: EmbeddingFormat }) {
  const format = o.format ?? GEMMA_FORMAT
  if (!(o.dims > 0 && format.maxChars > 0 && format.query.includes('{query}') && format.document.includes('{text}'))) throw new Error(`The embedding model ${o.id} needs dims, maxChars and prompts with {query} and {text} (catalog.json embedding)`)
  const key = `${o.id}@${o.dims}:${createHash('sha1').update(JSON.stringify([FORMAT_VERSION, format.query, format.document, format.maxChars])).digest('hex').slice(0, 8)}`
  let used = false
  /** urgent: a search, answered before index batches already waiting in the engine */
  const run = async (texts: string[], urgent = false) => {
    const path = o.modelPath()
    if (!path) return undefined
    used = true
    const raw = await o.engine.embed(path, texts.map((t) => t.slice(0, format.maxChars)), urgent ? { urgent } : undefined)
    if (raw.length !== texts.length) throw new Error(`The embedding model (${o.id}) returned ${raw.length} vectors for ${texts.length} texts`)
    return raw.map((v) => {
      if (v.length < o.dims) throw new Error(`The embedding model (${o.id}) returned vectors of ${v.length} numbers; the catalog keeps ${o.dims}. Check the catalog's embedding dims against the model.`)
      return toVector(v, o.dims)
    })
  }
  return {
    ready: () => !!o.modelPath(),
    model: () => key,
    /** a question's vector; undefined before the model is in */
    query: async (q: string) => (await run([queryText(q, format)], true))?.[0],
    /** pieces of meetings, each with its meeting's title */
    docs: (items: Array<{ title: string; text: string }>) => run(items.map((i) => docText(i.title, i.text, format))),
    /** let go with the notes model when the queue is idle (or a small Mac records) */
    async unload() { if (used) { used = false; await o.engine.unloadEmbed().catch((e) => console.error('letting the embedding model go failed', e)) } },
  }
}
export type Embedder = ReturnType<typeof createEmbedder>
