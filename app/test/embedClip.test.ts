import { describe, expect, it } from 'vitest'
import { clipToTokens } from '../src/engine/llm'
import catalog from '../../catalog/catalog.json'

// a tokenizer of words: each word one token
const words = { tokenize: (t: string) => t.split(' ').map((_, i) => i) as never, detokenize: (tokens: readonly unknown[]) => 'w '.repeat(tokens.length).trim() }

describe('the embedding model as the catalog gives it', () => {
  it('a text that fits is left as it is; a longer one is cut a few tokens short of the context', () => {
    expect(clipToTokens(words as never, 'a b c', 512)).toBe('a b c')
    const long = Array.from({ length: 600 }, (_, i) => `w${i}`).join(' ')
    expect(clipToTokens(words as never, long, 512).split(' ')).toHaveLength(504)
    expect(clipToTokens(words as never, long, 4).split(' ')).toHaveLength(1)
  })
  it('BGE small: its own prompts, 384 dims, and thresholds on its scale', () => {
    expect(catalog.embedding).toMatchObject({ id: 'bge-small-en-v1.5-q8_0', license: 'MIT', dims: 384,
      query: 'Represent this sentence for searching relevant passages: {query}', document: '{title}\n{text}' })
    expect(catalog.embedding.url).toMatch(/\/resolve\/[0-9a-f]{40}\//)
    expect(catalog.embedding.floor).toBeGreaterThan(0.4)
    expect(catalog.embedding.margin).toBeLessThan(0.2)
  })
})
