import type { ChunkKind } from './chunks'
/**
 * Meaning search: the embedding model's vectors, cut to the length kept and made unit length, so closeness is a dot
 * product. All of them are held in memory, a packed array per meeting, and searched by brute force: a thousand hours
 * of meetings is about 30,000 chunks, a few milliseconds.
 */

/**
 * How an embedding model wants its texts: a question ({query}) and a piece of a meeting ({title}, {text}), and the most
 * characters it reads of one (well inside its context). From the catalog (catalog.json embedding), so another model is
 * a catalog change; vectors name the model that made them, so a new one means the library is read again.
 */
export type EmbeddingFormat = { query: string; document: string; maxChars: number }

/**
 * How the code below turns texts into what the model reads and its output into a vector (docText, queryText,
 * toVector): part of every vector's name, so a change to them is a new number and the library is read again
 */
export const FORMAT_VERSION = 1

/** EmbeddingGemma's prompts; a chunk of about 300 words is cut well inside its 2,048 tokens */
export const GEMMA_FORMAT: EmbeddingFormat = { query: 'task: search result | query: {query}', document: 'title: {title} | text: {text}', maxChars: 6000 }

/** placeholders filled in one pass, so a "{text}" typed in a title or question stays as typed */
const fill = (template: string, values: Record<string, string>) => template.replace(/\{(\w+)\}/g, (all, k: string) => values[k] ?? all)

/** a question, as the model wants it */
export const queryText = (q: string, f: EmbeddingFormat = GEMMA_FORMAT) => fill(f.query, { query: q })
/**
 * a piece of a meeting, with its meeting's title. An untitled one: "none" where the template names the title (as
 * EmbeddingGemma's card asks), else nothing, so BGE's "{title}\n{text}" reads as the text alone
 */
export const docText = (title: string, text: string, f: EmbeddingFormat = GEMMA_FORMAT) => {
  const t = title.trim()
  return t ? fill(f.document, { title: t, text }) : fill(f.document, { title: /\w\s*:\s*\{title\}/.test(f.document) ? 'none' : '', text }).trim()
}

/** the first dims (a smaller embedding of their own, by how EmbeddingGemma was trained), at unit length */
export function toVector(raw: ArrayLike<number>, dims: number): Float32Array {
  const v = Float32Array.from(Array.prototype.slice.call(raw, 0, dims) as number[])
  let n = 0
  for (const x of v) n += x * x
  n = Math.sqrt(n) || 1
  for (let i = 0; i < v.length; i++) v[i] /= n
  return v
}

type Packed = { ids: number[]; kinds: Array<ChunkKind | undefined>; data: Float32Array; dims: number }

export class VectorIndex {
  private meetings = new Map<string, Packed>()

  has(meetingId: string) { return this.meetings.has(meetingId) }
  /** a meeting's vectors, all of them (replacing what was there) */
  set(meetingId: string, rows: Array<{ id: number; vector: Float32Array; kind?: ChunkKind }>) {
    if (!rows.length) { this.meetings.delete(meetingId); return }
    const dims = rows[0].vector.length
    const data = new Float32Array(rows.length * dims)
    rows.forEach((r, i) => data.set(r.vector.subarray(0, dims), i * dims))
    this.meetings.set(meetingId, { ids: rows.map((r) => r.id), kinds: rows.map((r) => r.kind), data, dims })
  }
  drop(meetingId: string) { this.meetings.delete(meetingId) }
  clear() { this.meetings.clear() }

  /** the k chunks closest to q, closest first; within: only those meetings */
  top(q: Float32Array, k: number, within?: Set<string>): number[] {
    return this.scored(q, k, within).map((b) => b.id)
  }

  /**
   * the k chunks closest to q with how close (the dot product of unit vectors: cosine similarity), closest first;
   * kind: only chunks of that kind (a chunk set without one counts as the transcript's)
   */
  scored(q: Float32Array, k: number, within?: Set<string>, kind?: ChunkKind): Array<{ id: number; s: number }> {
    const best: Array<{ id: number; s: number }> = []
    for (const [meetingId, p] of this.meetings) {
      if (within && !within.has(meetingId)) continue
      const d = Math.min(p.dims, q.length)
      for (let i = 0; i < p.ids.length; i++) {
        if (kind && (p.kinds[i] ?? 'transcript') !== kind) continue
        let s = 0
        const o = i * p.dims
        for (let j = 0; j < d; j++) s += p.data[o + j] * q[j]
        if (best.length < k) { best.push({ id: p.ids[i], s }); if (best.length === k) best.sort((a, b) => b.s - a.s) }
        else if (s > best[k - 1].s) {
          // keep the list sorted: drop the worst, put this one in its place
          let at = k - 1
          while (at > 0 && best[at - 1].s < s) { best[at] = best[at - 1]; at-- }
          best[at] = { id: p.ids[i], s }
        }
      }
    }
    return best.sort((a, b) => b.s - a.s)
  }
}

/** reciprocal rank fusion: each list adds 1 / (60 + rank); ties keep the order first seen */
export function fuse(lists: number[][], k = 60): number[] {
  const score = new Map<number, number>()
  for (const list of lists) list.forEach((id, rank) => score.set(id, (score.get(id) ?? 0) + 1 / (k + rank + 1)))
  return [...score.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id)
}
