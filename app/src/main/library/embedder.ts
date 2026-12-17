import type { Engine } from '../engine'
import { docText, GEMMA_FORMAT, queryText, toVector, type EmbeddingFormat } from './vectors'

/**
 * The embedding model as the library needs it, once it is downloaded: in an engine process of its own (index.ts), so a
 * search never waits for the notes model. model() names what made a vector (the model and the dims kept), so a new
 * model means new vectors. format: how the model wants its texts (EmbeddingGemma's when not given).
 */
export function createEmbedder(o: { engine: Pick<Engine, 'embed' | 'unloadEmbed'>; modelPath: () => string | undefined; id: string; dims: number; format?: EmbeddingFormat }) {
  const format = o.format ?? GEMMA_FORMAT
  let used = false
  const run = async (texts: string[]) => {
    const path = o.modelPath()
    if (!path) return undefined
    used = true
    return (await o.engine.embed(path, texts.map((t) => t.slice(0, format.maxChars)))).map((v) => toVector(v, o.dims))
  }
  return {
    ready: () => !!o.modelPath(),
    model: () => `${o.id}@${o.dims}`,
    /** a question's vector; undefined before the model is in */
    query: async (q: string) => (await run([queryText(q, format)]))?.[0],
    /** pieces of meetings, each with its meeting's title */
    docs: (items: Array<{ title: string; text: string }>) => run(items.map((i) => docText(i.title, i.text, format))),
    /** let go with the notes model when the queue is idle (or a small Mac records) */
    async unload() { if (used) { used = false; await o.engine.unloadEmbed().catch((e) => console.error('letting the embedding model go failed', e)) } },
  }
}
export type Embedder = ReturnType<typeof createEmbedder>
