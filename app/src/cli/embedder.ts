import { existsSync } from 'node:fs'
import { join } from 'node:path'
import catalog from '../../../catalog/catalog.json'
import { fileNameFor } from '../main/downloader'
import { createEmbedder, type Embedder } from '../main/library/embedder'

export const embedding = catalog.embedding
export const embeddingPath = (models: string) => join(models, 'embed', fileNameFor(embedding.url))
export function modelEmbedder(models: string, engine: Parameters<typeof createEmbedder>[0]['engine']): Embedder {
  const path = embeddingPath(models)
  return createEmbedder({ engine, modelPath: () => existsSync(path) ? path : undefined, id: embedding.id, dims: embedding.dims, format: embedding })
}
export function embeddingKey(): string {
  return createEmbedder({ engine: { embed: async () => [], unloadEmbed: async () => {} }, modelPath: () => undefined, id: embedding.id, dims: embedding.dims, format: embedding }).model()
}

export async function inProcessEmbedder(models: string): Promise<Embedder> {
  process.env.YOGURT_ENGINE_GPU = 'off'
  process.env.NODE_LLAMA_CPP_LOG_LEVEL = 'disabled'
  process.env.NODE_LLAMA_CPP_DEBUG = 'false'
  process.env.NODE_LLAMA_CPP_SKIP_DOWNLOAD = 'true'
  const { createLlm } = await import('../engine/llm')
  const llm = createLlm({ log: () => {} })
  return modelEmbedder(models, { embed: (path, texts) => llm.embed(path, texts), unloadEmbed: () => llm.unloadEmbed() })
}
