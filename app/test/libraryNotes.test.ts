import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore, type Store } from '../src/main/store'
import { Library } from '../src/main/library/store'
import { createEmbedder } from '../src/main/library/embedder'
import { createIndexer } from '../src/main/library/indexer'
import { retrieve } from '../src/main/library/retrieve'
import { chunkNotes, CHUNK_WORDS } from '../src/main/library/chunks'
import { createQueue } from '../src/main/notes/queue'

const dirs: string[] = []
const stores: Store[] = []
afterEach(() => { stores.splice(0).forEach((s) => s.close()); dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })) })

describe('notes and summaries cut into chunks', () => {
  it('keeps a heading with what follows it, labels each chunk, and gives it no time', () => {
    const chunks = chunkNotes('## Pricing\n- Twenty dollars a seat.\n\n## Hiring\n- Two more engineers.', 'summary')
    expect(chunks).toEqual([{ startMs: 0, endMs: 0, speakers: [], kind: 'summary', text: 'Summary:\n## Pricing\n- Twenty dollars a seat.\n## Hiring\n- Two more engineers.' }])
    expect(chunkNotes('<mine>Ask about the renewal</mine>', 'mine')[0].text).toBe('Your notes:\nAsk about the renewal')
    expect(chunkNotes('  \n ', 'mine')).toEqual([])
  })
  it('never makes a chunk longer than a transcript chunk, whatever the notes look like', () => {
    const sentence = 'The renewal depends on the security review finishing first. '
    for (const md of [sentence.repeat(120), 'word '.repeat(1000), Array.from({ length: 40 }, (_, i) => `## Topic ${i}\n- ${sentence.repeat(3)}`).join('\n')]) {
      const chunks = chunkNotes(md, 'mine')
      expect(chunks.length).toBeGreaterThan(1)
      for (const c of chunks) expect(c.text.replace(/^Your notes:\n/, '').split(/\s+/).filter(Boolean).length).toBeLessThanOrEqual(CHUNK_WORDS)
      // nothing is lost
      expect(chunks.map((c) => c.text.replace(/^Your notes:\n/, '')).join(' ').split(/\s+/).filter(Boolean).length).toBe(md.split(/\s+/).filter(Boolean).length)
    }
  })
})

/** a stand-in embedding model that knows what words mean: money, launches, or anything else */
const meaning = (t: string) => /pric|cost|dollar|money|budget/i.test(t.replace(/^.*\| (?:query|text): /s, '')) ? [1, 0, 0]
  : /launch|live|release|ship/i.test(t.replace(/^.*\| (?:query|text): /s, '')) ? [0, 1, 0] : [0, 0, 1]

async function rig() {
  const d = mkdtempSync(join(tmpdir(), 'yogurt-notes-index-'))
  dirs.push(d)
  const store = openStore(join(d, 'yogurt.db'))
  stores.push(store)
  const library = new Library(store.db)
  const embed = vi.fn(async (_p: string, texts: string[]) => texts.map(meaning))
  const embedder = createEmbedder({ engine: { embed, unloadEmbed: async () => {} }, modelPath: () => '/m/e.gguf', id: 'test', dims: 3 })
  const indexer = createIndexer({ store, library, embedder, queue: createQueue({ recording: () => false, smallMac: false }) })
  const now = Date.now()
  const m = store.createMeeting({ title: 'Weekly sync', startedAt: now - 3_600_000, endedAt: now, eventId: null, app: null, attendees: [], state: 'done' })
  store.addSegments([{ meetingId: m.id, track: 'me', startMs: 0, endMs: 1000, text: 'Hello everyone, quick one today.', speaker: null }])
  store.setNotes(m.id, { mine: 'Budget for the offsite is still open.\n\nCall Bo about the venue.', enhanced: '## Venue\n- Bo is looking at two places.' })
  await indexer.schedule()
  /** the texts the model was asked to read since the last look */
  const read = () => { const texts = embed.mock.calls.flatMap((c) => c[1]); embed.mockClear(); return texts }
  return { store, library, indexer, embedder, m, read, r: (q: string) => retrieve({ store, library, indexer, embedder }, q, { now }) }
}

describe('notes and summaries in the library', () => {
  it('are chunked and embedded with the transcript, and a question by meaning finds what only the notes say', async () => {
    const t = await rig()
    const kinds = t.store.db.prepare('SELECT kind, count(*) AS n FROM library_chunks GROUP BY kind ORDER BY kind').all()
    expect(kinds).toEqual([{ kind: 'mine', n: 1 }, { kind: 'summary', n: 1 }, { kind: 'transcript', n: 1 }])
    const got = await t.r('how much money do we have for the offsite?')
    expect(got.items[0]).toMatchObject({ meetingId: t.m.id, atMs: null })
    expect(got.items[0].text).toContain('Your notes:\nBudget for the offsite')
    // the transcript's own lists leave them out: where a line is, and a meeting's transcript in order
    expect(t.library.chunksOf(t.m.id).map((c) => c.kind)).toEqual(['transcript'])
    expect(t.library.chunks(t.library.wordHits(['budget'])).map((c) => c.kind)).toEqual([])
  })

  it('an edit to the notes reads again only the chunk that changed; a new title reads them all', async () => {
    const t = await rig()
    t.read()
    t.store.setNotes(t.m.id, { mine: 'Budget for the offsite is still open.\n\nCall Bo about the venue.', enhanced: '## Venue\n- Bo is looking at three places now.' })
    await t.indexer.changed(t.m.id)
    expect(t.read()).toEqual([expect.stringContaining('three places now')])
    // nothing changed: nothing read
    await t.indexer.changed(t.m.id)
    expect(t.read()).toEqual([])
    // the title is part of what each chunk is read with
    t.store.updateMeeting(t.m.id, { title: 'Offsite planning' })
    await t.indexer.changed(t.m.id)
    expect(t.read()).toHaveLength(3)
  })

  it('an edit to the notes leaves the rows of the chunks that did not change as they were', async () => {
    const t = await rig()
    const rows = () => t.store.db.prepare('SELECT id, kind, text FROM library_chunks WHERE meeting_id = ? ORDER BY id').all(t.m.id) as Array<{ id: number; kind: string; text: string }>
    const before = rows()
    t.store.setNotes(t.m.id, { mine: 'Budget for the offsite is still open.\n\nCall Bo about the venue.', enhanced: '## Venue\n- Bo found a third place.' })
    await t.indexer.changed(t.m.id)
    const after = rows()
    // the transcript's and the notes' rows are the same rows; only the summary's is new
    expect(after.filter((r) => r.kind !== 'summary')).toEqual(before.filter((r) => r.kind !== 'summary'))
    expect(after.find((r) => r.kind === 'summary')!.id).toBeGreaterThan(Math.max(...before.map((r) => r.id)))
    expect(after).toHaveLength(before.length)
  })

  it('a meeting in step is checked without reading its notes; a notes change is noticed all the same', async () => {
    const t = await rig()
    // what was counted (lines and notes) is kept: a check reads neither until a trigger clears it
    const counted = () => (t.store.db.prepare('SELECT lines FROM library_sources WHERE meeting_id = ?').get(t.m.id) as { lines: string | null }).lines
    expect(t.library.stale(t.m.id)).toBeUndefined()
    expect(counted()).not.toBeNull()
    t.store.setNotes(t.m.id, { mine: 'A new line.' })
    expect(counted()).toBeNull()
    expect(t.library.stale(t.m.id)).toBeDefined()
  })

  it('a meeting with no notes signs as before, so an update does not chunk the whole library again', async () => {
    const t = await rig()
    const plain = t.store.createMeeting({ title: 'No notes', startedAt: 1, endedAt: 2, eventId: null, app: null, attendees: [], state: 'done' })
    t.store.addSegments([{ meetingId: plain.id, track: 'me', startMs: 0, endMs: 1000, text: 'Just talking.', speaker: null }])
    await t.indexer.schedule()
    expect(t.library.stale(plain.id)).toBeUndefined()
    t.store.setNotes(plain.id, { mine: 'Now with a note' })
    expect(t.library.stale(plain.id)).toBeDefined()
  })
})
