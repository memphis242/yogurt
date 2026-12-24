import { expect, it, vi } from 'vitest'
import { enoughWords, matchedWords, windowsOf, rankPassages, meaningRanking } from '../src/cli/passages'
import { commandSpecs, globals, help, argumentsOf } from '../src/cli/args'
import { Store } from '../src/main/store'
import { Library } from '../src/main/library/store'
import { createContext } from '../src/cli/context'
import { searchPassages } from '../src/cli/search'

it('uses prefix words and the coverage threshold consistently', () => {
  expect(matchedWords('PostgreSQL storage stores', ['postgres', 'storage', 'missing'])).toEqual(['postgres', 'storage'])
  expect([enoughWords(1, 2), enoughWords(2, 4), enoughWords(2, 5)]).toEqual([false, true, false])
  expect(windowsOf([{ text: '## Decision', start: null, end: null }, { text: 'Ship tomorrow', start: null, end: null }])[0].text).toContain('Ship tomorrow')
})
it('weights a long question by meaning and a complete keyword match by words', () => {
  expect(rankPassages([{ id: 1, coverage: 0.5 }], [{ id: 2, similarity: 0.9 }])[0].id).toBe(2)
  expect(rankPassages([{ id: 1, coverage: 1 }], [{ id: 2, similarity: 0.9 }])[0].id).toBe(1)
})
it('keeps parser options, descriptions and help together for every command', () => {
  for (const [name, spec] of Object.entries(commandSpecs)) {
    expect(spec.description.trim().length).toBeGreaterThan(0)
    for (const [key, option] of Object.entries({ ...globals, ...spec.options })) {
      expect(option.description.trim().length).toBeGreaterThan(0)
      expect(help(name)).toContain(`--${key}`)
      const args = [name, ...Array<string>(spec.min).fill('latest'), `--${key}`, ...(option.type === 'string' ? [key === 'in' ? 'notes' : 'value'] : [])]
      expect(argumentsOf(args).command).toBe(name)
    }
  }
})
it('close reads visible lines, reports excerpt times and JSON fields, and quick skips document embedding', async () => {
  const store = new Store(':memory:'), library = new Library(store.db)
  try {
    const m = store.createMeeting({ title: 'Platform', startedAt: 1, endedAt: 50000, state: 'done', app: null, eventId: null, attendees: [] })
    store.addSegments([
      { meetingId: m.id, track: 'me', speaker: null, startMs: 0, endMs: 5000, text: 'Budget discussion ' + 'Review spending and delivery plans. '.repeat(15) },
      { meetingId: m.id, track: 'them', speaker: 'Priya', startMs: 10000, endMs: 15000, text: 'Moving to serving' },
      { meetingId: m.id, track: 'them', speaker: 'Priya', startMs: 20000, endMs: 25000, text: 'Chip co-design wins' },
      { meetingId: m.id, track: 'them', speaker: 'Echo', startMs: 21000, endMs: 26000, text: 'Hidden noise', hidden: true },
    ])
    library.setChunks(m.id, 'test', [], [{ text: 'You: Budget discussion\nPriya: Moving to serving\nPriya: Chip co-design wins', startMs: 0, endMs: 25000, speakers: ['You', 'Priya'] }])
    const c = library.chunksOf(m.id)[0]
    library.setVector(c.id, 'stand-in', new Float32Array([0.5, 0.866]))
    const ctx = createContext(store, '/unused', '/unused', { json: true }); ctx.myName = 'Abe'
    const docs = vi.fn(async (items: Array<{ title: string; text: string }>) => items.map(i => new Float32Array(i.text.includes('Chip') ? [1, 0] : [0, 1])))
    const deps = { embedder: async () => ({ model: () => 'stand-in', query: async () => new Float32Array([1, 0]), docs, unload: async () => {} }) }
    const hits = await searchPassages(ctx, 'hardware advantage', {}, deps)
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({ at_ms: 10000, start_ms: 10000, end_ms: 25000, similarity: 1, words_matched: [], found: ['meaning'] })
    expect(hits[0].text).toContain('Chip co-design')
    expect(hits[0].text).not.toContain('Hidden')
    expect(docs.mock.calls[0][0].every(i => i.title === '')).toBe(true)
    docs.mockClear()
    expect(await searchPassages(ctx, 'hardware advantage', { quick: true }, deps)).toEqual([])
    expect(docs).not.toHaveBeenCalled()
    const full = await searchPassages(ctx, 'budget', { 'words-only': true, full: true })
    expect(full[0].text).toContain('Abe:')
    const notes = store.createMeeting({ title: 'Prepared', startedAt: 2, endedAt: null, state: 'prepared', app: null, eventId: null, attendees: [] })
    store.setNotes(notes.id, { mine: 'PostgreSQL storage bottleneck' })
    expect((await searchPassages(ctx, 'postgres storage', { 'words-only': true }))[0]).toMatchObject({ meeting_id: notes.id, words_matched: ['postgres', 'storage'], similarity: null, at_ms: null })
  } finally { store.close() }
})

it('applies both the absolute floor and the margin from the best window', () => {
  const scores = new Map([[1, { similarity: 0.86 }], [2, { similarity: 0.8 }], [3, { similarity: 0.7 }], [4, { similarity: 0.55 }]])
  expect(meaningRanking(scores, 0.62, 0.1).map(s => s.id)).toEqual([1, 2])
  expect(meaningRanking(scores, 0.9, 0.1)).toEqual([])
})
