import { describe, expect, it } from 'vitest'
import { createMeaningSearch, fuseMeetings, meaningSnippet } from '../src/main/library/meaning'
import { toVector, VectorIndex } from '../src/main/library/vectors'
import type { LibraryChunk } from '../src/main/library/store'

const chunk = (id: number, meetingId: string, kind: LibraryChunk['kind'] = 'transcript', text = `chunk ${id}`): LibraryChunk =>
  ({ id, meetingId, startMs: id * 1000, endMs: id * 1000 + 500, text, speakers: [], kind })

function rig(o: { ready?: boolean; floor?: number; margin?: number; pageMargin?: number; query?: number[] | null } = {}) {
  const idx = new VectorIndex()
  // meeting a: two chunks close to the x axis; b: one in between; c: far away
  idx.set('a', [{ id: 1, vector: toVector([1, 0, 0], 3) }, { id: 2, vector: toVector([0.95, 0.3, 0], 3) }])
  idx.set('b', [{ id: 3, vector: toVector([0.9, 0.45, 0], 3), kind: 'summary' }])
  idx.set('c', [{ id: 4, vector: toVector([0, 0, 1], 3) }])
  const all = new Map([chunk(1, 'a'), chunk(2, 'a'), chunk(3, 'b', 'summary', 'Summary:\n## Budget\n**Travel** stays flat.'), chunk(4, 'c')].map((c) => [c.id, c]))
  const asked: string[] = []
  const search = createMeaningSearch({
    embedder: { ready: () => o.ready ?? true, query: async (q: string) => { asked.push(q); return o.query === null ? undefined : toVector(o.query ?? [1, 0, 0], 3) } },
    indexer: { vectors: () => idx, ensure: async () => {} },
    library: { chunks: (ids: number[]) => ids.flatMap((id) => all.get(id) ?? []) },
    options: { palette: { floor: o.floor ?? 0, margin: o.margin ?? 0.2 }, page: { floor: o.floor ?? 0, margin: o.pageMargin ?? 2 } },
  })
  return { search, asked }
}

describe('search by meaning', () => {
  it("ranks meetings by their best chunk, one hit each, and leaves out what is far from the best match", async () => {
    const { search } = rig()
    const hits = await search('travel budget', { palette: true })
    expect(hits.map((h) => [h.meetingId, h.chunk.id])).toEqual([['a', 1], ['b', 3]])
    // the search page lists every meeting over its floor
    expect((await search('travel budget')).map((h) => h.meetingId)).toEqual(['a', 'b', 'c'])
    expect(hits[0].score).toBeCloseTo(1, 5)
  })
  it('a wider margin lets in more; the floor keeps out a question nothing is close to', async () => {
    expect((await rig({ margin: 2 }).search('travel', { palette: true })).map((h) => h.meetingId)).toEqual(['a', 'b', 'c'])
    expect(await rig({ floor: 0.5, query: [0, 1, 0] }).search('weather')).toEqual([])
  })
  it('searches only the meetings asked for, and up to the limit', async () => {
    const { search } = rig({ margin: 2 })
    expect((await search('travel', { within: new Set(['b', 'c']) })).map((h) => h.meetingId)).toEqual(['b', 'c'])
    expect(await search('travel', { within: new Set() })).toEqual([])
    expect((await search('travel', { limit: 1 })).map((h) => h.meetingId)).toEqual(['a'])
  })
  it('asked for one kind of text, the best of that kind counts, not the best overall', async () => {
    // the summary chunk (b) is below a's transcript chunk; with the margin from the best overall it would be cut
    const { search } = rig({ margin: 0.05 })
    expect((await search('travel', { palette: true, kind: 'summary' })).map((h) => [h.meetingId, h.chunk.kind])).toEqual([['b', 'summary']])
    expect(await search('travel', { kind: 'mine' })).toEqual([])
  })
  it('a question of only small talk is not searched by meaning', async () => {
    const { search, asked } = rig()
    expect(await search('okay')).toEqual([])
    expect(await search('Sounds good, thanks!')).toEqual([])
    expect(asked).toEqual([])
    expect(await search('okay budget')).not.toEqual([])
  })
  it('finds nothing for a blank question, before the model is in, or when it gives no vector', async () => {
    const blank = rig()
    expect(await blank.search('   ')).toEqual([])
    expect(blank.asked).toEqual([])
    expect(await rig({ ready: false }).search('travel')).toEqual([])
    expect(await rig({ query: null }).search('travel')).toEqual([])
  })
  it('fuses meeting lists so a meeting found both ways comes first', () => {
    expect(fuseMeetings([['x', 'y'], ['y', 'z']])).toEqual(['y', 'x', 'z'])
    expect(fuseMeetings([[], ['z']])).toEqual(['z'])
  })
  it('shows a notes piece without its label or markdown, and cuts a long one at a word', () => {
    expect(meaningSnippet(chunk(3, 'b', 'summary', 'Summary:\n## Budget\n**Travel** stays flat.'))).toEqual({ field: 'summary', text: 'Budget Travel stays flat.' })
    expect(meaningSnippet(chunk(1, 'a', 'transcript', 'Ann: hello there'))).toEqual({ field: 'transcript', text: 'Ann: hello there' })
    const long = meaningSnippet(chunk(1, 'a', 'transcript', 'word '.repeat(100)), 20)
    expect(long.text).toBe('word word word word…')
  })
})
