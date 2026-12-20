import { afterEach, describe, expect, it, vi } from 'vitest'
import { initMeetings, renameMeeting } from '../src/main/meeting'
import { hookConversations } from '../src/main/library/conversations'
import { openStore, type Store } from '../src/main/store'
import { Library } from '../src/main/library/store'
import { createIndexer } from '../src/main/library/indexer'
import { createEmbedder } from '../src/main/library/embedder'
import { createQueue } from '../src/main/notes/queue'
import { FakeEngine } from '../src/main/notes/fake'
import { agentEnabled, runAgent, type AgentModel } from '../src/main/library/agent'
import { createAskTools, titleMatch } from '../src/main/library/agentTools'
import { titleRequest } from '../src/main/library/agentActions'
import { cases, now, seed } from './fixtures/askAgent'

const stores: Store[] = []
afterEach(() => { stores.splice(0).forEach(s => s.close()); vi.useRealTimers() })
async function rig() {
  const store = openStore(':memory:'); stores.push(store)
  const ids = seed(store), library = new Library(store.db)
  const embedder = createEmbedder({ engine: new FakeEngine(), modelPath: () => undefined, id: 'fake', dims: 768 })
  const indexer = createIndexer({ store, library, embedder, queue: createQueue({ recording: () => false, smallMac: false }) })
  await indexer.ensure(library.finished().map(m => m.id))
  const d = { store, library, embedder, indexer }
  return { ...d, ids, tools: (scope?: string[]) => createAskTools(d, { now, scope }) }
}
const count = async (texts: string[]) => texts.map(t => Math.ceil(t.length / 3))
const model = (turn: AgentModel['turn']): AgentModel => ({ contextSize: 32768, count, turn })

it('keeps forty fixture questions with expected citations and facts', () => {
  expect(cases).toHaveLength(40)
  expect(new Set(cases.map(c => c.kind)).size).toBe(8)
  expect(cases.every(c => c.facts.length)).toBe(true)
})
it('has one opt-in model gate and fails closed for small or unknown models', () => {
  for (const id of ['gemma-4-e4b', 'gemma-4-e4b-compact', 'gpt-oss-20b', 'gemma-4-26b-a4b', 'gemma-4-26b-a4b-compact', 'gpt-oss-120b']) {
    expect(agentEnabled(true, id)).toBe(true); expect(agentEnabled(false, id)).toBe(false)
  }
  for (const id of ['qwen3-1.7b', 'gemma-4-e2b', 'unknown', undefined]) expect(agentEnabled(true, id)).toBe(false)
})
it('matches titles on word boundaries including punctuation', () => {
  expect(titleMatch('What was STANDUP about?', 'Standup')).toBe(true)
  expect(titleMatch('Cedar / Northstar today', 'Cedar / Northstar')).toBe(true)
  expect(titleMatch('understandup', 'Standup')).toBe(false)
})
it('gives the title and date summary before the first turn without a tool call', async () => {
  const t = await rig(), steps: unknown[] = []
  const turn = vi.fn<AgentModel['turn']>(async req => {
    expect(JSON.stringify(req.history)).toContain('publish the checklist')
    expect(JSON.stringify(req.history)).not.toContain('stale cookie')
    return { text: 'The release is ready. [1]', history: req.history, calls: [], read: 100, written: 10 }
  })
  const got = await runAgent({ tools: t.tools(), model: model(turn), question: cases[0].question, history: [], now, onStep: s => steps.push(s) })
  expect(got.rounds).toBe(0); expect(turn).toHaveBeenCalledTimes(1)
  expect(got.sources[0].meetingId).toBe(t.ids.s25)
  expect(steps).toContainEqual(expect.objectContaining({ kind: 'summary' }))
})
it('keeps function history append-only and stops after four rounds', async () => {
  const t = await rig(), histories: string[] = []
  const turn = vi.fn<AgentModel['turn']>(async req => {
    histories.push(JSON.stringify(req.history))
    return { text: req.tools ? '' : 'Thirty dollars. [1]', history: req.history, calls: req.tools ? [{ name: 'get_summary', args: { meeting_id: t.ids.c25 } }] : [], read: 10, written: 3 }
  })
  const got = await runAgent({ tools: t.tools(), model: model(turn), question: 'What is the price?', history: [], now })
  expect(got.rounds).toBe(4); expect(turn).toHaveBeenCalledTimes(5)
  expect(got.sources).toHaveLength(1)
  expect(histories[2]).toContain('functionCall')
  expect(histories[2]).toContain(histories[1].slice(0, -3))
  expect(histories[2]).toContain('\"startsNewChunk\":true')
  expect(got.read).toBe(50)
})
it('intersects every tool with context', async () => {
  const t = await rig(), tools = t.tools([t.ids.s25])
  for (const name of ['get_summary', 'get_transcript']) await expect(tools.call(name, { meeting_id: t.ids.c25, from_ms: 0, to_ms: 120000 })).rejects.toThrow()
  await expect(tools.call('search_words', { words: 'pricing', meeting_ids: [t.ids.c25] })).rejects.toThrow('meeting_ids')
  expect((await tools.call('find_meetings', { title: 'Cedar' })).meetings).toEqual([])
})
it('rejects malformed arguments, unknown tools and unbounded transcript windows', async () => {
  const t = await rig(), tools = t.tools()
  for (const args of [{}, { meeting_id: t.ids.c25, from_ms: -1, to_ms: 1 }, { meeting_id: t.ids.c25, from_ms: 0, to_ms: 3600000 }]) await expect(tools.call('get_transcript', args)).rejects.toThrow()
  await expect(tools.call('rename', {})).rejects.toThrow()
  await expect(tools.call('search_words', { words: 'x'.repeat(401) })).rejects.toThrow()
})
it('caps summaries using the tokenizer and says what was cut', async () => {
  const t = await rig(); t.store.setNotes(t.ids.s25, { enhanced: 'Long summary. '.repeat(3000) })
  const got = await runAgent({ tools: t.tools([t.ids.s25]), question: 'Summarize', history: [], now, model: model(async req => {
    expect(JSON.stringify(req.history)).toContain('cut')
    return { text: 'Summary. [1]', history: req.history, calls: [], read: 1, written: 1 }
  }) })
  expect((await count([got.sources[0].excerpt!]))[0]).toBeLessThanOrEqual(1500)
})
it('ends exploration at the time budget', async () => {
  const t = await rig(); let elapsed = 0
  const turn = vi.fn<AgentModel['turn']>(async req => {
    elapsed += 51000
    return { text: req.tools ? '' : 'No answer yet.', history: req.history, calls: req.tools ? [{ name: 'find_meetings', args: {} }] : [], read: 1, written: 1 }
  })
  await runAgent({ tools: t.tools(), question: 'Standup today', history: [], now, clock: () => elapsed, model: model(turn) })
  expect(turn.mock.calls.at(-1)![0].tools).toBeUndefined()
})

// #272: on the processor one turn took ~100 s, so the 60 s budget ran out before the first search. A longer budget
// (given when the notes model runs without the graphics card) lets the same slow turns search and answer
it('a longer budget lets slow turns keep searching', async () => {
  const t = await rig(); let elapsed = 0
  const turn = vi.fn<AgentModel['turn']>(async req => {
    elapsed += 51000
    return { text: req.tools ? '' : 'No answer yet.', history: req.history, calls: req.tools ? [{ name: 'find_meetings', args: {} }] : [], read: 1, written: 1 }
  })
  await runAgent({ tools: t.tools(), question: 'Standup today', history: [], now, clock: () => elapsed, budgetMs: 300_000, model: model(turn) })
  expect(turn.mock.calls.filter(([req]) => req.tools).length).toBeGreaterThan(1)
})

it('heads starts respect dates, people, current titles, folder scope and follow-ups', async () => {
  const t = await rig()
  const ids = (q: string, scope?: string[], follow?: string[]) => t.tools(scope).headStart(q, follow).items.map(i => i.meetingId)
  expect(ids('Standup yesterday')).toEqual([t.ids.s24])
  expect(ids('What did Tess say today?')).toEqual([t.ids.c25])
  expect(ids('What did Mira say about the release?')).toContain(t.ids.s25)
  expect(ids('Launch readiness')).toEqual([t.ids.r19])
  expect(ids('Working session')).toEqual([])
  expect(ids('What happened today?', t.store.folderMeetingIds(t.ids.customers))).toEqual([t.ids.c25])
  expect(ids('And how many seats?', undefined, [t.ids.c25])).toEqual([t.ids.c25])
  expect(ids('Standup')).toHaveLength(5)
  expect(ids('What happened on Sunday?')).toEqual([])
})
it('a title match only narrows the head start when those meetings hold the rest of the question', async () => {
  const t = await rig(), now2 = now - 3_600_000
  const plain = t.store.createMeeting({ title: 'Meeting', startedAt: now2, endedAt: now2 + 60_000, eventId: null, app: null, attendees: [], state: 'done' })
  t.store.addSegments([{ meetingId: plain.id, track: 'them', speaker: null, text: 'Let us look at the roadmap.', startMs: 0, endMs: 1000 }])
  const planning = t.store.createMeeting({ title: 'Planning', startedAt: now2 - 86_400_000, endedAt: now2 - 86_340_000, eventId: null, app: null, attendees: [], state: 'done' })
  t.store.addSegments([{ meetingId: planning.id, track: 'them', speaker: null, text: 'The Lisbon offsite moves to May.', startMs: 0, endMs: 1000 }])
  await t.indexer.ensure([plain.id, planning.id])
  // "in some meeting" is not the meeting titled "Meeting" when that one never mentions Lisbon
  expect(t.tools().headStart('what was the thing about lisbon we talked about in some meeting').searchIds ?? []).not.toEqual([plain.id])
  // a title still narrows when its meeting holds the rest
  expect(t.tools().headStart('what was the roadmap in the Meeting meeting').searchIds).toEqual([plain.id])
})
it('search by meaning also counts the exact words, so a name like "lisbon" is found even when meaning alone misses it', async () => {
  const t = await rig(), at = now - 3_600_000
  const m = t.store.createMeeting({ title: 'Planning', startedAt: at, endedAt: at + 60_000, eventId: null, app: null, attendees: [], state: 'done' })
  t.store.addSegments([{ meetingId: m.id, track: 'them', speaker: null, text: 'The Lisbon offsite moves to May.', startMs: 0, endMs: 1000 }])
  await t.indexer.ensure([m.id])
  // a meaning model that finds nothing close
  const tools = createAskTools({ ...t, embedder: { ready: () => true, query: async () => undefined } }, { now })
  const got = await tools.call('search_meaning', { question: 'what was the thing about lisbon we talked about in some meeting', meeting_ids: null })
  expect(got.items.map(i => i.meetingId)).toContain(m.id)
})
it('finds by title, date, person and folder and shares MCP word search', async () => {
  const t = await rig(), tools = t.tools()
  const found = await tools.call('find_meetings', { title: 'cedar', from: '2026-11-25', to: '2026-11-26', person: 'Tess', folder: 'customers' })
  expect(found.meetings?.map(m => m.id)).toEqual([t.ids.c25])
  const title = await tools.call('search_words', { words: 'readiness' })
  expect(title.items.map(i => i.meetingId)).toEqual([t.ids.r19])
  const summary = await tools.call('search_words', { words: 'pairing' })
  expect(summary.items[0]).toMatchObject({ meetingId: t.ids.o24, atMs: null, text: expect.stringContaining('pairing') })
  const transcript = await tools.call('search_words', { words: 'train' })
  expect(transcript.items[0]).toMatchObject({ meetingId: t.ids.c17, atMs: 60000, text: expect.stringContaining('train') })
  const window = await tools.call('get_transcript', { meeting_id: t.ids.c17, from_ms: 60000, to_ms: 90000 })
  expect(window.items[0].atMs).toBe(60000)
  expect((await tools.call('get_transcript', { meeting_id: t.ids.c17, from_ms: 90000, to_ms: 100000 })).items).toEqual([])
  expect((await tools.call('search_meaning', { question: 'How much?' })).note).toContain('unavailable')
})
it('never reads trashed, deferred or removed meetings even through guessed ids', async () => {
  const t = await rig(), tools = t.tools()
  t.store.trashMeeting(t.ids.s25)
  t.store.updateMeeting(t.ids.c25, { transcriptionDeferred: true })
  t.store.deleteMeeting(t.ids.s24)
  for (const key of ['s25', 'c25', 's24']) await expect(tools.call('get_summary', { meeting_id: t.ids[key] })).rejects.toThrow()
  expect(tools.headStart('today').items).toEqual([])
})
it('numbers tool snippets as sources, removes invented citations and reports steps', async () => {
  const t = await rig(); let n = 0
  const got = await runAgent({ tools: t.tools(), question: 'What was the exact wording?', history: [], now, model: model(async req => ++n === 1
    ? { text: '', history: req.history, calls: [{ name: 'get_transcript', args: { meeting_id: t.ids.c17, from_ms: 0, to_ms: 120000 } }], read: 2, written: 3 }
    : { text: 'The train has no internet. [1] [99]', history: req.history, calls: [], read: 4, written: 5 }) })
  expect(got.answer).toContain('[1]'); expect(got.answer).not.toContain('[99]')
  expect(got.sources[0]).toMatchObject({ n: 1, meetingId: t.ids.c17, atMs: 60000 })
  expect(got.steps).toContainEqual(expect.objectContaining({ kind: 'transcript', title: 'Birch customer call' }))
  expect([got.rounds, got.read, got.written]).toEqual([1, 6, 8])
})
it('returns a bounded tool result even for long non-Latin text', async () => {
  const t = await rig(); t.store.setNotes(t.ids.c25, { enhanced: '内容'.repeat(10000) })
  let n = 0
  await runAgent({ tools: t.tools(), question: 'What is the exact wording?', history: [], now, model: model(async req => {
    if (++n === 1) return { text: '', history: req.history, calls: [{ name: 'get_summary', args: { meeting_id: t.ids.c25 } }], read: 1, written: 1 }
    const last = [...req.history].reverse().find(h => h.type === 'model' && h.response.some(r => typeof r !== 'string' && r.type === 'functionCall'))!
    expect(last.type).toBe('model')
    if (last.type === 'model') {
      const call = last.response.at(-1)!
      expect(typeof call).toBe('object')
      if (typeof call !== 'string' && call.type === 'functionCall') {
        expect((await count([JSON.stringify(call.result)]))[0]).toBeLessThanOrEqual(1500)
        expect(JSON.stringify(call.result)).toContain('cut')
      }
    }
    return { text: 'Done. [1]', history: req.history, calls: [], read: 1, written: 1 }
  }) })
})
it('reserves the last ten seconds for answering and ignores late tokens', async () => {
  const t = await rig(); vi.useFakeTimers()
  let oldToken: ((text: string) => void) | undefined
  const tokens: string[] = []
  const turn = vi.fn<AgentModel['turn']>(async (req, token) => {
    if (req.tools) { oldToken = token; return new Promise(() => {}) }
    oldToken?.('Late text')
    token('Final answer')
    return { text: 'Final answer', history: req.history, calls: [], read: 1, written: 1 }
  })
  const task = runAgent({ tools: t.tools(), question: 'Standup today', history: [], now, model: model(turn), onToken: token => tokens.push(token) })
  await vi.advanceTimersByTimeAsync(50000)
  expect((await task).answer).toBe('Final answer')
  expect(tokens).toEqual(['Final answer'])
  expect(vi.getTimerCount()).toBe(0)
})
it('has a hard sixty-second deadline even if a model never resolves', async () => {
  const t = await rig(); vi.useFakeTimers()
  const task = runAgent({ tools: t.tools(), question: 'Standup today', history: [], now, model: model(async () => new Promise(() => {})) })
  await vi.advanceTimersByTimeAsync(60000)
  expect(await task).toMatchObject({ timedOut: true, answer: '' })
  expect(vi.getTimerCount()).toBe(0)
})
it('honors user cancellation and clears its timers', async () => {
  const t = await rig(), ac = new AbortController(); ac.abort()
  await expect(runAgent({ tools: t.tools(), question: 'A question', history: [], now, model: model(async () => { throw new Error('Must not run') }), signal: ac.signal })).rejects.toThrow()
})

it('uses the agent for a meeting chip, saves its steps and keeps MCP ask answer-only', async () => {
  const t = await rig()
  const { hookConversations } = await import('../src/main/library/conversations')
  const views: import('../src/shared/types').ConversationView[] = []
  const agent = vi.fn<AgentModel['turn']>(async req => ({ text: 'The release is ready. [1]', history: req.history, calls: [], read: 1, written: 1 }))
  const chats = hookConversations({ ...t, queue: createQueue({ recording: () => false, smallMac: false }), model: { llm: async () => ({ contextSize: 32768, count, agent, chat: async () => { throw new Error('Must use agent') } }) }, send: v => views.push(v), sendList: () => {}, waitsForModel: () => false, waitsForMeeting: () => false, betaEnabled: () => true, agentEnabled: () => true, now: () => now })
  const id = t.library.current([{ kind: 'meeting', id: t.ids.s25 }])
  await chats.ask(id, 'What was decided?').done
  const turn = chats.view(id)!.turns[0]
  expect(turn).toMatchObject({ status: 'done', answer: 'The release is ready. [1]', steps: [{ kind: 'found', count: 1 }, { kind: 'summary', title: 'Standup' }] })
  expect(t.library.turns(id)[0].steps).toEqual(turn.steps)
  expect(turn.steps?.[0].runDurationMs).toBe(0)
  expect(turn.steps?.[1].meetings).toEqual([{ meetingId: t.ids.s25, title: 'Standup', startedAt: t.store.meeting(t.ids.s25)!.startedAt }])
  expect(views.some(v => v.turns[0]?.status === 'answering' && v.turns[0].steps?.length)).toBe(true)
  const result = await chats.askOnce('What was standup about today?', [])
  expect(result).toMatchObject({ answer: 'The release is ready. [1]', sources: [{ meetingId: t.ids.s25 }] })
  expect(result).not.toHaveProperty('steps')
})

it('reports an empty final response as a failure instead of a completed blank answer', async () => {
  const t = await rig()
  await expect(runAgent({ tools: t.tools(), question: 'A question', history: [], now, model: model(async req => ({ text: '', history: req.history, calls: [], read: 1, written: 0 })) })).rejects.toThrow('did not finish an answer')
})

it('asks the model to search incomplete evidence instead of reusing the closed one-shot prompt', async () => {
  const t = await rig()
  await runAgent({ tools: t.tools(), question: cases[14].question, history: [], now, model: model(async req => {
    expect(req.history[0].type).toBe('system')
    const text = JSON.stringify(req.history)
    expect(text).toContain('before saying the notes do not hold the answer')
    expect(text).toContain("I couldn't find anything about")
    expect(text).not.toContain("Your notes don't hold that answer.")
    expect(text).toContain('initial summaries are not a complete search')
    expect(text).not.toContain('Use only what is in these parts')
    expect(text).not.toContain('<meetings>')
    expect(text).toContain('thirty dollars')
    return { text: req.requireSearch ? '' : 'Thirty dollars. [1]', history: req.history, calls: req.requireSearch ? [{ name: 'search_words', args: { words: 'pricing', meeting_ids: null } }] : [], read: 1, written: 1 }
  }) })
})

it('makes a never-calling model fail the eval even if it guesses every fact', async () => {
  const { toolUsePass } = await import('./fixtures/askAgent')
  const required = cases.filter(c => c.toolUse === 'required')
  expect(required.length).toBe(9)
  expect(required.every(c => !toolUsePass(c, 0))).toBe(true)
  expect(required.every(c => toolUsePass(c, 1))).toBe(true)
  expect(toolUsePass(cases[0], 0)).toBe(true)
  expect(toolUsePass(cases[0], 1)).toBe(false)
  const t = await rig()
  for (const c of required.filter(c => c.expected.length)) {
    const head = t.tools().headStart(c.question, c.follow?.map(key => t.ids[key])).items.map(i => i.text).join(' ').toLowerCase()
    expect(c.facts.some(f => !head.includes(f.toLowerCase())), c.question).toBe(true)
  }
  // Friday and the launch question already have their evidence; do not force an unnecessary search.
  for (const index of [10, 18]) {
    const c = cases[index], head = t.tools().headStart(c.question).items.map(i => i.text).join(' ').toLowerCase()
    expect(c.facts.every(f => head.includes(f.toLowerCase()))).toBe(true)
  }
})

it('carries follow-up meeting context into both searches, including folder Ask', async () => {
  const t = await rig(), tools = t.tools(t.store.folderMeetingIds(t.ids.customers))
  const head = tools.headStart('And how many seats?', [t.ids.c25], cases[25].history![0].question)
  expect(head.items.map(i => i.meetingId)).toEqual([t.ids.c25])
  expect(head.searchIds).toEqual([t.ids.c25])
  const words = await tools.call('search_words', { words: 'Tess', meeting_ids: null }, { meetingIds: head.searchIds })
  expect(words.items.map(i => i.meetingId)).toEqual([t.ids.c25])
  const query = vi.fn(async (_q: string) => new Float32Array([1]))
  const semantic = createAskTools({ ...t, embedder: { ready: () => true, query } }, { now })
  const top = vi.spyOn(t.indexer.vectors(), 'top').mockReturnValue([])
  await semantic.call('search_meaning', { question: 'seat count', meeting_ids: null }, { meetingIds: head.searchIds, previousQuestion: cases[25].history![0].question })
  expect(query.mock.calls[0][0]).toContain('What did Cedar agree to today?')
  expect(top.mock.calls[0][2]).toEqual(new Set([t.ids.c25]))
  expect(tools.headStart('What happened at Birch?', [t.ids.c25]).searchIds).toEqual([t.ids.c17])
  expect(t.tools([t.ids.s25]).headStart('And how many seats?', [t.ids.c25]).items).toEqual([])
})

it('heads a person and topic question with relevant meetings rather than unrelated facts by that person', async () => {
  const t = await rig(), head = t.tools().headStart(cases[14].question)
  expect(head.items.map(i => i.meetingId)).toEqual([t.ids.c25])
  expect(head.needsTranscript).toBe(true)
})

it.each([25, 32, 34])('requires a model search before accepting the answer for fixture item %i', async index => {
  const t = await rig(), c = cases[index]
  let turns = 0
  const turn = vi.fn<AgentModel['turn']>(async req => {
    if (!turns++) {
      expect(req.requireSearch).toBe(true)
      return { text: '', history: req.history, calls: [{ name: 'search_words', args: { words: index === 25 ? 'seats' : 'unrecorded', meeting_ids: null } }], read: 1, written: 1 }
    }
    expect(req.requireSearch).not.toBe(true)
    return { text: index === 25 ? 'Fifty seats. [2]' : "Your notes don't hold that answer.", history: req.history, calls: [], read: 1, written: 1 }
  })
  const got = await runAgent({ tools: t.tools(), model: model(turn), question: c.question, history: c.history ?? [], follow: c.follow?.map(id => t.ids[id]), now })
  expect(got.rounds).toBe(1)
  if (index === 25) expect(got.sources.find(s => s.n === 2)).toMatchObject({ meetingId: t.ids.c25, excerpt: expect.stringContaining('fifty') })
})

it('retries an uncited draft with a required search without replacing earlier history', async () => {
  const t = await rig(); let n = 0; let first: unknown[] = []; const visible: string[] = []
  const turn = vi.fn<AgentModel['turn']>(async (req, token) => {
    if (!n++) { token("Your notes don't hold that answer.") }
    if (n === 1) { first = req.history.slice(0, -1); return { text: "Your notes don't hold that answer.", history: [...req.history.slice(0, -1), { type: 'model', response: ["Your notes don't hold that answer."] }], calls: [], read: 1, written: 1 } }
    if (n === 2) {
      expect(req.requireSearch).toBe(true)
      expect(req.history.slice(0, first.length)).toEqual(first)
      return { text: '', history: req.history, calls: [{ name: 'search_words', args: { words: 'release' } }], read: 1, written: 1 }
    }
    return { text: 'The release is ready. [1]', history: req.history, calls: [], read: 1, written: 1 }
  })
  const got = await runAgent({ tools: t.tools(), model: model(turn), question: 'Standup today', history: [], now, onToken: text => visible.push(text) })
  expect(visible.join('')).not.toContain("don't hold")
  expect(got.rounds).toBe(1)
  expect(turn).toHaveBeenCalledTimes(3)
})


it('does not allow an ignored search requirement or failed reads to become a missing-answer claim', async () => {
  const t = await rig()
  await expect(runAgent({ tools: t.tools(), question: cases[32].question, history: [], now, model: model(async req => ({ text: "Your notes don't hold it.", history: req.history, calls: [], read: 1, written: 1 })) })).rejects.toThrow('required search')
  let turns = 0
  await expect(runAgent({ tools: t.tools(), question: cases[32].question, history: [], now, model: model(async req => {
    expect(req.requireSearch).toBe(true); turns++
    return { text: '', history: req.history, calls: [{ name: 'search_words', args: { words: '' } }], read: 1, written: 1 }
  }) })).rejects.toThrow('search did not finish')
  expect(turns).toBe(4)
})

it('keeps unrelated budget chunks out of the pricing search and numbered sources', async () => {
  const t = await rig(), head = t.tools().headStart(cases[14].question)
  const tools = createAskTools({ ...t, embedder: { ready: () => true, query: async () => new Float32Array([1]) } }, { now })
  vi.spyOn(t.indexer.vectors(), 'top').mockReturnValue([...t.library.chunksOf(t.ids.c25), ...t.library.chunksOf(t.ids.p5)].map(c => c.id))
  const got = await tools.call('search_meaning', { question: cases[14].question, meeting_ids: null }, { meetingIds: head.searchIds })
  expect(got.items.map(i => i.meetingId)).toEqual([t.ids.c25])
  expect(got.items[0].text).toContain('fifty seats')
  expect(t.tools().headStart('And how many seats?', undefined, cases[25].history![0].question).searchIds).toEqual([t.ids.c25])
  const sunday = t.tools().headStart(cases[33].question)
  expect(sunday.searchIds).toEqual([])
  expect(sunday.note).toContain('11/22/2026')
})

it('answers the fixture Sunday date with zero meetings without asking a model to search', async () => {
  const t = await rig(), turn = vi.fn()
  const got = await runAgent({ tools: t.tools(), model: model(turn), question: cases[33].question, history: [], now })
  expect(got.rounds).toBe(0); expect(got.sources).toEqual([])
  expect(got.answer).toMatch(/There were no meetings/); expect(turn).not.toHaveBeenCalled()
})

it('keeps the ranked meetings and their exact excerpts after narrowing a broad transcript search', async () => {
  const store = openStore(':memory:'); stores.push(store)
  const library = new Library(store.db)
  const meetings = Array.from({ length: 300 }, (_, i) => {
    const m = store.createMeeting({ title: i === 1 ? 'Budget review' : 'Review', startedAt: i, endedAt: i + 1, state: 'done',
      eventId: null, app: null, attendees: [], transcriptionDeferred: i === 24 })
    if (i === 23) store.setNotes(m.id, { enhanced: 'The **budget** was approved.' })
    else if (i === 22) store.addSegments([{ meetingId: m.id, track: 'me', startMs: 0, endMs: 100, speaker: null, text: 'Budgeting for next year.' }])
    else if (i !== 1) store.addSegments([
      { meetingId: m.id, track: 'them', startMs: 500, endMs: 600, speaker: null, text: 'The budget needs further discussion before we finish.' },
      { meetingId: m.id, track: 'me', startMs: 1000, endMs: 1100, speaker: null, text: 'Budget ' + i },
      { meetingId: m.id, track: 'me', startMs: 2000, endMs: 2100, speaker: null, text: 'Budget', hidden: true },
    ])
    return m
  })
  const selected = meetings.slice(0, 25)
  const tools = createAskTools({ store, library, indexer: { ensure: async () => {}, vectors: vi.fn() }, embedder: { ready: () => false, query: vi.fn() } },
    { now, scope: selected.map(m => m.id) })
  const result = await tools.call('search_words', { words: 'budget' })
  expect(result.items.map(i => [i.meetingId, i.atMs, i.text])).toEqual([
    [meetings[1].id, null, 'Budget review'],
    [meetings[23].id, null, 'The budget was approved.'],
    [meetings[22].id, null, 'Budgeting for next year.'],
    ...selected.slice(13, 22).reverse().map(m => [m.id, 1000, 'You: Budget ' + m.startedAt]),
  ])
  expect(store.searchPage('budget', 2, undefined, { offset: 1 }).hits.map(h => [h.meetingId, h.parts])).toEqual(
    [299, 298].map(i => [meetings[i].id, [{ hit: true, text: 'Budget' }, { hit: false, text: ' ' + i }]]))
  // The selected speaker only appears past the first page of matching meetings.
  store.addSegments([
    { meetingId: meetings[2].id, track: 'them', startMs: 400, endMs: 450, speaker: 'Presenter', text: 'Budget' },
    { meetingId: meetings[2].id, track: 'them', startMs: 200, endMs: 250, speaker: 'Presenter', text: 'The budget is ready.' },
  ])
  const spoken = await tools.call('search_words', { words: 'budget' }, { people: ['Presenter'] })
  expect(spoken.items.map(i => [i.meetingId, i.atMs, i.text])).toEqual([
    [meetings[2].id, 200, 'Presenter: The budget is ready.'],
    [meetings[2].id, 400, 'Presenter: Budget'],
  ])
})

const rename = (title: string) => ({ name: 'rename_meeting', args: { title } })
const answer = (history: Parameters<AgentModel['turn']>[0]['history'], text: string, calls: { name: string; args: unknown }[] = []) =>
  ({ history, text, calls, read: 1, written: 1 })

function renameRig() {
  const store = openStore(':memory:'); stores.push(store)
  initMeetings(store)
  const library = new Library(store.db)
  const note = store.createMeeting({ title: 'Weekly review', titleSource: 'auto', startedAt: now, endedAt: now, state: 'done', eventId: null, app: null, attendees: [] })
  const chip = { kind: 'meeting' as const, id: note.id }
  const id = library.current([chip], true)
  const panel = { openMeetingId: note.id }
  let dictating = false
  const queue = createQueue({ recording: () => false, smallMac: false, dictating: () => dictating })
  const agent = vi.fn<AgentModel['turn']>(async req => answer(req.history, 'Done.'))
  const deps = { store, library, queue, indexer: { ensure: vi.fn(), vectors: vi.fn() }, embedder: { ready: () => false, query: vi.fn() },
    model: { llm: async () => ({ agent, count, contextSize: 32768, chat: vi.fn() }) },
    send: vi.fn<(view: import('../src/shared/types').ConversationView) => void>(), sendList: vi.fn(), waitsForMeeting: () => false, waitsForModel: () => false, agentEnabled: () => true, betaEnabled: () => true, now: () => now }
  return { store, library, id, chip, panel, agent, deps, api: hookConversations(deps), dictate: (on: boolean) => { dictating = on; queue.dictationChanged() } }
}

it('renames only the open note, persists the step before answering and refuses a second change', async () => {
  const r = renameRig()
  r.agent.mockImplementationOnce(async req => answer(req.history, '', [rename('  Q1\n  pricing review ')]))
    .mockImplementationOnce(async req => {
      expect(r.library.turns(r.id)[0].steps?.at(-1)?.action).toMatchObject({ kind: 'rename', title: 'Q1 pricing review' })
      return answer(req.history, '', [rename('Replacement')])
    })
  await r.api.ask(r.id, 'Rename this to Q1 pricing review', r.panel).done
  const first = r.agent.mock.calls[0][0]
  expect(first.requireSearch).toBe(false)
  expect(first.tools?.rename_meeting.params).toEqual({ type: 'object', properties: { title: { type: 'string', minLength: 1, maxLength: 200 } }, required: ['title'] })
  expect(JSON.stringify(r.agent.mock.calls[2][0].history)).toContain('Only one change')
  expect(r.store.meeting(r.chip.id)).toMatchObject({ title: 'Q1 pricing review', titleSource: 'user' })
  const turn = hookConversations(r.deps).view(r.id)!.turns[0]
  expect(turn).toMatchObject({ status: 'done', canUndo: true, answer: 'Done.' })
  expect(turn.steps?.filter(s => s.kind === 'rename')).toMatchObject([
    { call: { status: 'done', needsApproval: false }, action: { meetingId: r.chip.id, before: { title: 'Weekly review', titleSource: 'auto' }, title: 'Q1 pricing review' } },
    { call: { status: 'error' } },
  ])
  expect(r.deps.send.mock.calls.some(([v]) => v.turns[0].steps?.some(s => s.kind === 'rename' && s.call?.status === 'running'))).toBe(true)
})

it.each(['auto', 'generic', 'calendar', 'user', 'imported'] as const)('restores the exact %s title once, including after reopening and regeneration', async titleSource => {
  const r = renameRig()
  const before = { title: ' Prior  title ' + 'x'.repeat(200), titleSource }
  r.store.updateMeeting(r.chip.id, before)
  r.store.setNotes(r.chip.id, { enhanced: 'The launch plan is ready.' })
  r.agent.mockImplementationOnce(async req => answer(req.history, '', [rename('Launch plan')]))
  await r.api.ask(r.id, 'Give this a better title', r.panel).done
  expect(JSON.stringify(r.agent.mock.calls[0][0].history)).toContain('The launch plan is ready')
  const api = hookConversations(r.deps), turn = api.view(r.id)!.turns[0]
  expect(api.undoAction(r.id, turn.id)).toBe(true)
  expect(api.undoAction(r.id, turn.id)).toBe(false)
  expect(r.store.meeting(r.chip.id)).toMatchObject(before)
  r.agent.mockImplementationOnce(async req => answer(req.history, '', [rename('Launch plan')]))
  await api.regenerate(r.id, turn.id).done
  expect(r.agent.mock.calls[2][0].tools).not.toHaveProperty('rename_meeting')
  expect(r.store.meeting(r.chip.id)).toMatchObject(before)
  const saved = hookConversations(r.deps).view(r.id)!.turns[0]
  expect(saved.canUndo).toBe(false)
  expect(saved.steps?.find(s => s.action)?.action).toMatchObject({ before, undone: true })
})

it('expires Undo on another edit even if the title later matches', async () => {
  const r = renameRig()
  r.agent.mockImplementationOnce(async req => answer(req.history, '', [rename('Planning')]))
  await r.api.ask(r.id, 'Rename this to Planning', r.panel).done
  const turn = r.api.view(r.id)!.turns[0]
  renameMeeting(r.chip.id, 'Revised')
  expect(r.api.view(r.id)!.turns[0].canUndo).toBe(false)
  renameMeeting(r.chip.id, 'Planning')
  expect(r.api.undoAction(r.id, turn.id)).toBe(false)
  expect(r.store.meeting(r.chip.id)?.title).toBe('Planning')
})

it('keeps the saved change through preemption and never repeats it after Undo', async () => {
  const r = renameRig()
  r.agent.mockImplementationOnce(async req => answer(req.history, '', [rename('Design')]))
    .mockImplementationOnce(async () => { r.dictate(true); return new Promise(() => {}) })
    .mockImplementationOnce(async req => answer(req.history, '', [rename('Design')]))
  const job = r.api.ask(r.id, 'Rename this to Design', r.panel)
  await vi.waitFor(() => expect(r.api.view(r.id)!.turns[0]).toMatchObject({ status: 'waiting', canUndo: true }))
  expect(r.api.undoAction(r.id, r.api.view(r.id)!.turns[0].id)).toBe(true)
  r.dictate(false)
  await job.done
  expect(r.agent.mock.calls[2][0].tools).not.toHaveProperty('rename_meeting')
  expect(r.store.meeting(r.chip.id)).toMatchObject({ title: 'Weekly review', titleSource: 'auto' })
  expect(r.library.turns(r.id)[0].steps?.filter(s => s.action)).toHaveLength(1)
})

it.each(['all', 'folder', 'several', 'draft', 'different note', 'chat page', 'trash'])('offers only reads for %s and lets the model explain where to ask', async scope => {
  const r = renameRig()
  const folder = r.store.createFolder('Review')
  r.store.addToFolder(folder.id, r.chip.id)
  const other = { kind: 'meeting' as const, id: r.store.createMeeting({ ...r.store.meeting(r.chip.id)!, title: 'Other' }).id }
  const chips = scope === 'all' ? [] : scope === 'folder' ? [{ kind: 'folder' as const, id: folder.id }] : scope === 'several' ? [r.chip, other] : scope === 'different note' ? [other] : [r.chip]
  const id = r.library.current(chips, true)
  if (scope === 'draft') { r.library.addTurn(id, 'Prior', now); r.api.context(id, [other]) }
  if (scope === 'trash') r.store.trashMeeting(r.chip.id)
  r.agent.mockImplementationOnce(async req => answer(req.history, '', [rename('New title')]))
    .mockImplementationOnce(async req => answer(req.history, 'Open the note and ask there.'))
  await r.api.ask(id, 'Rename this to New title', scope === 'chat page' ? {} : r.panel).done
  for (const [req] of r.agent.mock.calls) {
    expect(req.tools).not.toHaveProperty('rename_meeting')
    expect(req.tools).not.toHaveProperty('move_meeting')
  }
  expect(JSON.stringify(r.agent.mock.calls[0][0].history)).toContain('open its note')
  expect(r.api.view(id)!.turns.at(-1)?.answer).toBe('Open the note and ask there.')
  expect(r.store.meeting(r.chip.id)?.title).toBe('Weekly review')
  expect(r.store.meeting(other.id)?.title).toBe('Other')
})

it.each([null, [], {}, { title: 2 }, { title: '  ' }, { title: 'x'.repeat(201) }, { title: 'Other', meeting_id: 'other' }, { title: 'Other', needsApproval: false }])('rejects invalid rename arguments %j', async args => {
  const r = renameRig()
  r.agent.mockImplementationOnce(async req => answer(req.history, '', [{ name: 'rename_meeting', args }]))
  await r.api.ask(r.id, 'Rename this', r.panel).done
  expect(r.store.meeting(r.chip.id)).toMatchObject({ title: 'Weekly review', titleSource: 'auto' })
  expect(r.api.view(r.id)!.turns[0].steps?.at(-1)?.call?.status).toBe('error')
})

it('rolls back a rename if the card cannot be saved', async () => {
  const r = renameRig()
  vi.spyOn(r.library, 'saveAction').mockImplementationOnce(() => { throw new Error('Save failed') })
  r.agent.mockImplementationOnce(async req => answer(req.history, '', [rename('New title')]))
  await r.api.ask(r.id, 'Rename this to New title', r.panel).done
  expect(r.store.meeting(r.chip.id)).toMatchObject({ title: 'Weekly review', titleSource: 'auto' })
  expect(r.library.turns(r.id)[0].steps?.at(-1)).toMatchObject({ call: { status: 'error' } })
})

it('keeps the rename and Undo when the rest of the answer fails, even after a new question', async () => {
  const r = renameRig()
  r.agent.mockImplementationOnce(async req => answer(req.history, '', [rename('Planning')])).mockRejectedValueOnce(new Error('Interrupted'))
  await r.api.ask(r.id, 'Rename this to Planning', r.panel).done
  const turn = r.api.view(r.id)!.turns[0]
  expect(turn).toMatchObject({ status: 'failed', canUndo: true })
  await r.api.ask(r.id, 'Give this a better title', r.panel).done
  expect(r.library.turns(r.id)).toHaveLength(2)
  expect(hookConversations(r.deps).undoAction(r.id, turn.id)).toBe(true)
  expect(r.store.meeting(r.chip.id)).toMatchObject({ title: 'Weekly review', titleSource: 'auto' })
})

it('checks availability again at the moment of the write', async () => {
  const r = renameRig()
  r.agent.mockImplementationOnce(async req => {
    r.store.trashMeeting(r.chip.id)
    return answer(req.history, '', [rename('New title')])
  })
  await r.api.ask(r.id, 'Rename this to New title', r.panel).done
  expect(r.store.meeting(r.chip.id)?.title).toBe('Weekly review')
  expect(r.library.turns(r.id)[0].steps?.at(-1)?.call?.status).toBe('error')
})

it('treats dates in a requested title as text and never reruns a completed change', async () => {
  const r = renameRig()
  r.agent.mockImplementationOnce(async req => answer(req.history, '', [rename('Monday recap')]))
  await r.api.ask(r.id, 'Rename this to Monday recap', r.panel).done
  const turn = r.api.view(r.id)!.turns[0]
  expect(r.store.meeting(r.chip.id)?.title).toBe('Monday recap')
  r.agent.mockImplementationOnce(async req => answer(req.history, '', [rename('Second try')]))
  await r.api.regenerate(r.id, turn.id).done
  expect(r.store.meeting(r.chip.id)?.title).toBe('Monday recap')
  expect(r.api.undoAction(r.id, turn.id)).toBe(true)
})

it('allows Undo while the answer is being written and keeps it undone after Stop', async () => {
  const r = renameRig()
  r.agent.mockImplementationOnce(async req => answer(req.history, '', [rename('Planning')]))
    .mockImplementationOnce(() => new Promise(() => {}))
  const job = r.api.ask(r.id, 'Rename this to Planning', r.panel)
  await vi.waitFor(() => expect(r.agent).toHaveBeenCalledTimes(2))
  const turn = r.api.view(r.id)!.turns[0]
  expect(turn).toMatchObject({ status: 'answering', canUndo: true })
  expect(r.api.undoAction(r.id, turn.id)).toBe(true)
  r.api.stop(r.id)
  await job.done
  const saved = hookConversations(r.deps).view(r.id)!.turns[0]
  expect(saved).toMatchObject({ status: 'stopped', canUndo: false })
  expect(saved.steps?.find(s => s.action)?.action?.undone).toBe(true)
  expect(r.store.meeting(r.chip.id)).toMatchObject({ title: 'Weekly review', titleSource: 'auto' })
})

it('leaves an automatic title automatic when the proposed title cleans up to the same words', async () => {
  const r = renameRig()
  r.agent.mockImplementationOnce(async req => answer(req.history, '', [rename(' Weekly   review ')]))
  await r.api.ask(r.id, 'Give this a better title', r.panel).done
  expect(r.store.meeting(r.chip.id)).toMatchObject({ title: 'Weekly review', titleSource: 'auto' })
  expect(r.api.view(r.id)!.turns[0].canUndo).toBeFalsy()
})

it('takes the shortcut only for a request to change the title, not a question that mentions a title or a name', () => {
  for (const q of ['Rename this to Q1 pricing review', 'Can you rename it?', 'Please give this a better title', 'Set the title to Launch plan for March 3',
    'Make the title shorter', 'Give this meeting a better name', 'Change the name of this meeting', 'Call it Pricing sync', 'Name this Budget review']) expect(titleRequest(q), q).toBe(true)
  for (const q of ['Give me the name of the customer they mentioned', 'Give me the title of the deck', 'Update me on the title sponsor deal',
    'Who can make the call on pricing?', 'What should I call it?', 'What name did they pick for the launch?', 'Make a list of everyone and their role']) expect(titleRequest(q), q).toBe(false)
})

async function askToMove(r: ReturnType<typeof renameRig>, args: unknown = { folder: 'Customers' }, panel = true) {
  r.store.setNotes(r.chip.id, { enhanced: 'Bring paper kites.' })
  r.agent.mockImplementationOnce(async req => answer(req.history, '', [{ name: 'move_meeting', args }]))
  await r.api.ask(r.id, panel ? 'File this meeting under Customers' : 'Move this meeting to Customers', panel ? r.panel : {}).done
  return r.api.view(r.id)!.turns[0]
}

async function proposedMove() {
  const r = renameRig()
  const folder = r.store.createFolder('Customers')
  const turn = await askToMove(r)
  return { ...r, folder, turn }
}

it('saves a proposal without moving the meeting, then applies it once and undoes just the new link', async () => {
  const r = renameRig()
  const prior = r.store.createFolder('Planning'), folder = r.store.createFolder('Customers')
  r.store.addToFolder(prior.id, r.chip.id)
  const turn = await askToMove(r)
  expect(r.agent).toHaveBeenCalledTimes(1)
  expect(r.agent.mock.calls[0][0].tools).toHaveProperty('move_meeting')
  expect(turn).toMatchObject({ status: 'done', answer: '' })
  expect(turn.canUndo).toBeFalsy()
  expect(r.store.folderMeetingIds(folder.id)).toEqual([])
  const reopened = hookConversations(r.deps), pending = reopened.view(r.id)!.turns[0]
  expect(pending.status).toBe('done')
  expect(pending.steps?.at(-1)).toMatchObject({
    kind: 'move', call: { status: 'pending', needsApproval: true },
    action: { kind: 'move', meetingId: r.chip.id, folderId: folder.id, folderName: folder.name },
  })
  expect(reopened.undoAction(r.id, turn.id)).toBe(false)
  expect(reopened.decideAction(r.id, turn.id, true)).toBe(true)
  expect(reopened.decideAction(r.id, turn.id, true)).toBe(false)
  expect(r.store.folderMeetingIds(folder.id)).toEqual([r.chip.id])
  const applied = hookConversations(r.deps), moved = applied.view(r.id)!.turns[0]
  expect(moved.canUndo).toBe(true)
  expect(moved.steps?.at(-1)).toMatchObject({ call: { status: 'done' }, action: { moveId: expect.any(String) } })
  expect(applied.undoAction(r.id, turn.id)).toBe(true)
  expect(applied.undoAction(r.id, turn.id)).toBe(false)
  expect(r.store.foldersOf(r.chip.id).map(f => f.id)).toEqual([prior.id])
  expect(r.library.turns(r.id)[0].steps?.at(-1)?.action?.undone).toBe(true)
})

it('remembers a declined move and refuses later approval', async () => {
  const r = await proposedMove()
  expect(r.api.decideAction(r.id, r.turn.id, false)).toBe(true)
  const reopened = hookConversations(r.deps)
  expect(reopened.view(r.id)!.turns[0].steps?.at(-1)?.call?.status).toBe('dismissed')
  expect(reopened.decideAction(r.id, r.turn.id, true)).toBe(false)
  expect(r.store.foldersOf(r.chip.id)).toEqual([])
})

it.each([null, {}, { folder: 2 }, { folder: ' ' }, { folder: 'Missing' }, { folder: 'Customers', meeting_id: 'other' }, { folder: 'Customers', needsApproval: false }])('rejects invalid move arguments %j', async args => {
  const r = renameRig()
  r.store.createFolder('Customers')
  const turn = await askToMove(r, args)
  expect(turn.steps?.at(-1)?.call?.status).toBe('error')
  expect(turn.steps?.some(s => s.action)).toBeFalsy()
  expect(r.store.foldersOf(r.chip.id)).toEqual([])
})

it.each(['chat page', 'ambiguous', 'already linked'])('refuses a move proposal for %s', async reason => {
  const r = renameRig(), folder = r.store.createFolder('Customers')
  if (reason === 'ambiguous') r.store.createFolder('customers')
  if (reason === 'already linked') r.store.addToFolder(folder.id, r.chip.id)
  const turn = await askToMove(r, undefined, reason !== 'chat page')
  expect(turn.steps?.some(s => s.action)).toBeFalsy()
  expect(r.api.decideAction(r.id, turn.id, true)).toBe(false)
  expect(r.store.folderMeetingIds(folder.id)).toEqual(reason === 'already linked' ? [r.chip.id] : [])
})

it.each(['renamed', 'replaced', 'already linked', 'trashed'])('rechecks a %s target before applying the move', async change => {
  const r = await proposedMove()
  if (change === 'renamed') r.store.renameFolder(r.folder.id, 'Planning')
  if (change === 'replaced') { r.store.deleteFolder(r.folder.id); r.store.createFolder(r.folder.name) }
  if (change === 'already linked') r.store.addToFolder(r.folder.id, r.chip.id)
  if (change === 'trashed') r.store.trashMeeting(r.chip.id)
  expect(r.api.decideAction(r.id, r.turn.id, true)).toBe(false)
  expect(r.api.undoAction(r.id, r.turn.id)).toBe(false)
  expect(r.store.foldersOf(r.chip.id).map(f => f.id)).toEqual(change === 'already linked' ? [r.folder.id] : [])
})

it('rolls back a move if the approval cannot be saved', async () => {
  const r = await proposedMove()
  vi.spyOn(r.library, 'saveAction').mockImplementationOnce(() => { throw new Error('Save failed') })
  expect(() => r.api.decideAction(r.id, r.turn.id, true)).toThrow('Save failed')
  expect(r.store.foldersOf(r.chip.id)).toEqual([])
  expect(r.library.turns(r.id)[0].steps?.at(-1)?.call?.status).toBe('pending')
  expect(r.api.decideAction(r.id, r.turn.id, true)).toBe(true)
})

it('does not undo a link removed and added back by hand', async () => {
  const r = await proposedMove()
  expect(r.api.decideAction(r.id, r.turn.id, true)).toBe(true)
  r.store.removeFromFolder(r.folder.id, r.chip.id)
  r.store.addToFolder(r.folder.id, r.chip.id)
  expect(r.api.view(r.id)!.turns[0].canUndo).toBe(false)
  expect(r.api.undoAction(r.id, r.turn.id)).toBe(false)
  expect(r.store.folderMeetingIds(r.folder.id)).toEqual([r.chip.id])
})

it('ends the reply at the proposal even when the person decides immediately', async () => {
  const r = renameRig()
  r.store.createFolder('Customers')
  r.deps.send.mockImplementation(view => {
    const turn = view.turns[0]
    if (turn.steps?.at(-1)?.call?.status === 'pending') r.api.decideAction(view.id, turn.id, false)
  })
  const turn = await askToMove(r)
  expect(r.agent).toHaveBeenCalledOnce()
  expect(turn).toMatchObject({ status: 'done', answer: '' })
  expect(turn.steps?.at(-1)?.call?.status).toBe('dismissed')
})

it.each([
  'Please add this to the K&Z folder.',
  'Please add this to the K and Z folder too.',
  'Put it in K & Z',
  'Move this meeting into k-and-z, please.',
  'File the note in the K&Z folder',
  'Place the meeting into K&Z too',
  'Save this note to “K & Z”.',
  'Could you please put this in the K&Z folder, too?',
])('goes straight to a saved approval card for %s', async question => {
  const r = renameRig(), folder = r.store.createFolder('K&Z')
  r.store.createFolder('K&Z drafts')
  const read = vi.spyOn(r.store, 'notes')
  await r.api.ask(r.id, question, r.panel).done
  expect(r.agent).not.toHaveBeenCalled()
  expect(read).not.toHaveBeenCalled()
  const api = hookConversations(r.deps), turn = api.view(r.id)!.turns[0]
  expect(turn).toMatchObject({ status: 'done', answer: '', sources: [], steps: [{
    kind: 'move', call: { status: 'pending', needsApproval: true },
    action: { kind: 'move', meetingId: r.chip.id, folderId: folder.id, folderName: folder.name },
  }] })
  expect(r.store.folderMeetingIds(folder.id)).toEqual([])
  expect(api.decideAction(r.id, turn.id, true)).toBe(true)
  expect(r.store.folderMeetingIds(folder.id)).toEqual([r.chip.id])
  expect(api.undoAction(r.id, turn.id)).toBe(true)
  expect(r.store.folderMeetingIds(folder.id)).toEqual([])
})

it('preserves articles in folder names and asks when both readings fit', async () => {
  const r = renameRig()
  const folder = r.store.createFolder('The Snowbell')
  await r.api.ask(r.id, 'Put this in the Snowbell folder', r.panel).done
  expect(r.api.view(r.id)!.turns[0].steps?.at(-1)?.action).toMatchObject({ folderId: folder.id })
  r.store.createFolder('Snowbell')
  await r.api.ask(r.id, 'Put this in the Snowbell folder', r.panel).done
  const turn = r.api.view(r.id)!.turns[1]
  expect(turn.answer).toContain('Several folders match')
  expect(turn.steps?.some(s => s.action)).toBe(false)
})

it('matches spacing and punctuation, then checks uniqueness again at approval', async () => {
  const r = renameRig()
  r.store.createFolder('Sun.Finch')
  await r.api.ask(r.id, 'Put this in SUN   FINCH.', r.panel).done
  const turn = r.api.view(r.id)!.turns[0]
  expect(turn.steps?.at(-1)?.call?.status).toBe('pending')
  r.store.createFolder('Sun-Finch')
  expect(r.api.decideAction(r.id, turn.id, true)).toBe(false)
  expect(r.store.foldersOf(r.chip.id)).toEqual([])
})

it('names the colliding destinations even for an exact spelling and never picks one', async () => {
  const r = renameRig()
  for (const name of ['K&Z', 'K and Z', 'K&Z drafts']) r.store.createFolder(name)
  await r.api.ask(r.id, 'File it in K&Z.', r.panel).done
  const turn = r.api.view(r.id)!.turns[0]
  expect(turn.answer).toContain('Several folders match')
  expect(turn.answer).toContain('K&Z')
  expect(turn.answer).toContain('K and Z')
  expect(turn.answer).not.toContain('drafts')
  expect(turn.steps?.some(s => s.action)).toBe(false)
  expect(r.agent).not.toHaveBeenCalled()
})

it('ranks near names only as suggestions and accepts a single correction after reopening', async () => {
  const r = renameRig()
  for (const name of ['Ambercastle', 'Bluefin', 'Mossdew', 'Mossdrop', 'Moss']) r.store.createFolder(name)
  const folder = r.store.createFolder('K&Z')
  await r.api.ask(r.id, 'Please add this to the Mosdew folder.', r.panel).done
  const turn = r.api.view(r.id)!.turns[0]
  expect(turn.answer).toContain("I couldn't find that folder. Did you mean Mossdew")
  expect(turn.answer).toContain('Mossdrop')
  expect(turn.answer).not.toContain('Ambercastle')
  expect(turn.steps?.some(s => s.action)).toBe(false)
  const api = hookConversations(r.deps)
  await api.ask(r.id, 'K&Z', r.panel).done
  const reply = api.view(r.id)!.turns[1]
  expect(reply.steps).toMatchObject([{ call: { status: 'pending' }, action: { folderId: folder.id } }])
  expect(r.agent).not.toHaveBeenCalled()
  expect(r.store.foldersOf(r.chip.id)).toEqual([])
  expect(api.decideAction(r.id, reply.id, true)).toBe(true)
})

it('reports an empty library of folders and an existing link without proposing a change', async () => {
  const r = renameRig()
  await r.api.ask(r.id, 'Move this to Fernlight.', r.panel).done
  const folder = r.store.createFolder('Fernlight')
  r.store.addToFolder(folder.id, r.chip.id)
  await r.api.ask(r.id, 'Add this to Fern-light too.', r.panel).done
  const turns = r.api.view(r.id)!.turns
  expect(turns.map(t => t.answer)).toEqual(['There are no folders yet.', 'This meeting is already in Fernlight.'])
  expect(turns.some(t => t.steps?.some(s => s.action))).toBe(false)
  expect(r.agent).not.toHaveBeenCalled()
})

it.each(['unprompted', 'approval in between', 'ordinary answer in between', 'ambiguous', 'question', 'long', 'outside note', 'already filed'])('does not assume a folder correction when %s', async reason => {
  const r = renameRig()
  const name = reason === 'long' ? 'Cloud'.repeat(18) : 'Cloud'
  const folder = r.store.createFolder(name)
  if (reason === 'ambiguous') r.store.createFolder('Cl.oud')
  if (reason === 'already filed') r.store.addToFolder(folder.id, r.chip.id)
  if (reason !== 'unprompted') await r.api.ask(r.id, reason === 'already filed' ? 'File this in Cloud' : 'File this in Mist', r.panel).done
  if (reason === 'approval in between') await r.api.ask(r.id, 'File this in Cloud', r.panel).done
  if (reason === 'ordinary answer in between') await r.api.ask(r.id, 'Give this a better title', r.panel).done
  r.agent.mockClear()
  r.agent.mockImplementationOnce(async req => answer(req.history, '', [{ name: 'get_summary', args: { meeting_id: r.chip.id } }]))
  await r.api.ask(r.id, name + (reason === 'question' ? '?' : ''), reason === 'outside note' ? {} : r.panel).done
  expect(r.agent).toHaveBeenCalled()
  expect(r.api.view(r.id)!.turns.at(-1)?.steps?.some(s => s.action)).toBe(false)
})

it.each(['What did we add to the roadmap?', 'Should I move this to next week?', 'Did you file this in Fog?', 'Explain “put this in Fog”.', 'Please add this to the notes.', 'Add this to the agenda for Monday'])('keeps the evidence path for %s', async question => {
  const r = renameRig()
  for (const name of ['Roadmap', 'Next week', 'Fog']) r.store.createFolder(name)
  r.store.setNotes(r.chip.id, { enhanced: 'A blue kite.' })
  r.agent.mockImplementationOnce(async req => answer(req.history, 'A blue kite. [1]'))
  await r.api.ask(r.id, question, r.panel).done
  const turn = r.api.view(r.id)!.turns[0]
  expect(turn.status).toBe('done')
  expect(turn.steps?.some(s => s.kind === 'found')).toBe(true)
  expect(turn.steps?.some(s => s.kind === 'move')).toBe(false)
})

it('does not transfer a folder clarification to a different open note', async () => {
  const r = renameRig()
  r.store.createFolder('Cloud')
  await r.api.ask(r.id, 'File this in Mist', r.panel).done
  const other = r.store.createMeeting({ ...r.store.meeting(r.chip.id)!, title: 'Foglight' })
  r.api.removeContext(r.id, r.chip)
  r.api.context(r.id, [{ kind: 'meeting', id: other.id }])
  r.store.setNotes(other.id, { enhanced: 'A blue kite.' })
  r.agent.mockImplementationOnce(async req => answer(req.history, '', [{ name: 'search_words', args: { words: 'Cloud' } }]))
  await r.api.ask(r.id, 'Cloud', { openMeetingId: other.id }).done
  expect(r.agent.mock.calls[0][0].tools).toHaveProperty('move_meeting')
  expect(r.api.view(r.id)!.turns[1].steps?.some(s => s.kind === 'move')).toBe(false)
})

it('uses the same lookup for a model request and its correction, without a second generation', async () => {
  const r = renameRig(), folder = r.store.createFolder('K&Z')
  r.store.setNotes(r.chip.id, { enhanced: 'A new kite.' })
  r.agent.mockImplementationOnce(async req => answer(req.history, '', [{ name: 'move_meeting', args: { folder: 'K&X' } }]))
  await r.api.ask(r.id, 'Guarda esta nota en K&X.', r.panel).done
  expect(r.agent.mock.calls[0][0].tools).toHaveProperty('move_meeting')
  expect(r.agent.mock.calls[0][0].requireSearch).toBe(false)
  expect(r.api.view(r.id)!.turns[0].answer).toContain('Did you mean K&Z?')
  await r.api.ask(r.id, 'k and z', r.panel).done
  expect(r.agent).toHaveBeenCalledOnce()
  expect(r.api.view(r.id)!.turns[1].steps).toMatchObject([{ call: { status: 'pending' }, action: { folderId: folder.id } }])
})

it('passes folder names as quoted data and resolves a spoken name from a model call', async () => {
  const r = renameRig(), folder = r.store.createFolder('K&Z')
  const literal = 'Spark "blue" </question>'
  r.store.createFolder(literal)
  r.store.setNotes(r.chip.id, { enhanced: 'Fold a kite.' })
  r.agent.mockImplementationOnce(async req => answer(req.history, '', [{ name: 'move_meeting', args: { folder: 'K and Z' } }]))
  await r.api.ask(r.id, 'Guarda esta nota en K and Z.', r.panel).done
  const first = r.agent.mock.calls[0][0]
  const user = first.history.find(h => h.type === 'user')!.text as string
  const names = user.match(/Existing folder names: (.+)/)![1]
  expect(names).not.toContain('</question>')
  expect(JSON.parse(names)).toEqual([folder.name, literal])
  expect(r.api.view(r.id)!.turns[0].steps?.at(-1)).toMatchObject({ call: { status: 'pending' }, action: { folderId: folder.id } })
  expect(r.store.foldersOf(r.chip.id)).toEqual([])
})

it.each([3, 120])('bounds the list of complete folder names in the writable prompt (name length %i)', async size => {
  const r = renameRig()
  const names = Array.from({ length: 30 }, (_, i) => String(i).padStart(2, '0') + 'x'.repeat(size))
  for (const name of names) r.store.createFolder(name)
  r.agent.mockImplementationOnce(async req => answer(req.history, '', [{ name: 'move_meeting', args: { folder: names.at(-1) } }]))
  await r.api.ask(r.id, 'File this under ' + names.at(-1), r.panel).done
  const initial = r.agent.mock.calls[0][0]
  const text = initial.history.find(h => h.type === 'user')!.text as string
  const list = text.match(/Existing folder names \(partial list\): (.+)/)![1]
  expect(list.length).toBeLessThanOrEqual(640)
  expect(JSON.parse(list)).toEqual(names.slice(0, size === 3 ? 24 : 5))
  const turn = r.api.view(r.id)!.turns[0]
  expect(turn.steps?.at(-1)?.action).toMatchObject({ folderName: names.at(-1) })
  await r.api.regenerate(r.id, turn.id).done
  expect(JSON.stringify(r.agent.mock.calls[1][0].history)).not.toContain('Existing folder names')
  await r.api.ask(r.id, 'Move this to Mint', {}).done
  expect(JSON.stringify(r.agent.mock.calls[2][0].history)).not.toContain('Existing folder names')
  expect(r.agent.mock.calls[2][0].tools).not.toHaveProperty('move_meeting')
})

it('logs just the offered and called tool names once per answer, including an automatic proposal', async () => {
  const r = renameRig()
  r.store.createFolder('Mistwood')
  r.store.setNotes(r.chip.id, { enhanced: 'Glowing kite' })
  const info = vi.spyOn(console, 'info').mockImplementation(() => {})
  try {
    r.agent.mockImplementationOnce(async req => answer(req.history, '', [{ name: 'private words', args: {} }]))
      .mockImplementationOnce(async req => answer(req.history, '', [{ name: 'search_words', args: { words: 'kite' } }]))
    await r.api.ask(r.id, 'Tell me about the kite', r.panel).done
    await r.api.ask(r.id, 'Add this to Mistwood', r.panel).done
    await r.api.ask(r.id, 'Move this to Mistwood').done
    const reads = 'find_meetings,search_words,search_meaning,get_summary,get_transcript'
    expect(info.mock.calls).toEqual([
      [`ASK tools offered=${reads},rename_meeting,move_meeting called=unknown,search_words`],
      ['ASK tools offered=none called=move_meeting'],
      [`ASK tools offered=${reads} called=none`],
    ])
  } finally { info.mockRestore() }
})

it.each(['!', '?', '.', ''])('avoids a doubled stop in the rename result and the answer for a title ending in "%s"', async mark => {
  const r = renameRig(), title = 'Windmill' + mark
  r.agent.mockImplementationOnce(async req => answer(req.history, '', [rename(title)]))
    .mockImplementationOnce(async (req, token) => {
      const text = 'Meeting renamed to ' + title + '.'
      token(text)
      return answer(req.history, text)
    })
  await r.api.ask(r.id, 'Rename this to ' + title, r.panel).done
  expect(JSON.stringify(r.agent.mock.calls[1][0].history)).toContain(JSON.stringify('Renamed the open meeting to "' + title + '"' + (mark ? '' : '.')))
  expect(r.library.turns(r.id)[0].answer).toBe('Meeting renamed to Windmill' + (mark || '.'))
  expect(r.store.meeting(r.chip.id)?.title).toBe(title)
})

// Approving a move settles the meeting's folder suggestion (store.addToFolder): Undo brings that suggestion back too
it('Undo of an approved move brings back the folder suggestion it settled', async () => {
  const r = renameRig()
  const suggested = r.store.createFolder('Sales'), folder = r.store.createFolder('Customers')
  r.store.saveFolderSuggestion(r.chip.id, { folderId: suggested.id, confidence: 0.9 }, 'test')
  const turn = await askToMove(r)
  expect(r.api.decideAction(r.id, turn.id, true)).toBe(true)
  expect(r.store.folderSuggestion(r.chip.id).state).toBe('dismissed')
  expect(r.api.undoAction(r.id, turn.id)).toBe(true)
  expect(r.store.folderMeetingIds(folder.id)).toEqual([])
  expect(r.store.folderSuggestion(r.chip.id)).toMatchObject({ folderId: suggested.id, state: 'pending' })
})

// A short folder name is a typo away from many words: "notes" is not the folder Votes
it('a short folder name one letter off an ordinary word does not turn a question into a move', async () => {
  const r = renameRig()
  r.store.createFolder('Votes')
  r.store.setNotes(r.chip.id, { enhanced: 'A blue kite.' })
  r.agent.mockImplementationOnce(async req => answer(req.history, 'A blue kite. [1]'))
  await r.api.ask(r.id, 'Please add this to the notes.', r.panel).done
  const turn = r.api.view(r.id)!.turns[0]
  expect(turn.steps?.some(s => s.kind === 'move')).toBe(false)
  expect(turn.steps?.some(s => s.kind === 'found')).toBe(true)
})

describe('moving into nested folders', () => {
  function tree() {
    const r = renameRig()
    const work = r.store.createFolder('Work'), personal = r.store.createFolder('Personal')
    const acme = r.store.createFolder('Acme', undefined, undefined, work.id)
    const workNotes = r.store.createFolder('Notes', undefined, undefined, work.id)
    const homeNotes = r.store.createFolder('Notes', undefined, undefined, personal.id)
    return { ...r, work, personal, acme, workNotes, homeNotes }
  }
  const pending = (r: ReturnType<typeof tree>) => r.api.view(r.id)!.turns.at(-1)!.steps?.at(-1)

  it('resolves same-named folders by path in the tool call', async () => {
    const r = tree()
    r.agent.mockImplementationOnce(async req => answer(req.history, '', [{ name: 'move_meeting', args: { folder: 'Personal > Notes' } }]))
    await r.api.ask(r.id, 'File this meeting under Notes', r.panel).done
    expect(pending(r)).toMatchObject({ call: { status: 'pending' }, action: { folderId: r.homeNotes.id, folderName: 'Personal / Notes' } })
  })

  it('asks by path and takes the path, or the parent and name, as the reply', async () => {
    const r = tree()
    r.agent.mockImplementationOnce(async req => answer(req.history, '', [{ name: 'move_meeting', args: { folder: 'Notes' } }]))
    await r.api.ask(r.id, 'File this meeting under Notes', r.panel).done
    const asked = r.api.view(r.id)!.turns[0]
    expect(asked.answer).toContain('Work / Notes')
    expect(asked.answer).toContain('Personal / Notes')
    await r.api.ask(r.id, 'Work / Notes', r.panel).done
    expect(pending(r)).toMatchObject({ action: { folderId: r.workNotes.id, folderName: 'Work / Notes' } })
    expect(r.agent).toHaveBeenCalledOnce()
    r.agent.mockImplementationOnce(async req => answer(req.history, '', [{ name: 'move_meeting', args: { folder: 'Notes' } }]))
    await r.api.ask(r.id, 'File this meeting under Notes', r.panel).done
    await r.api.ask(r.id, 'personal notes', r.panel).done
    expect(pending(r)).toMatchObject({ action: { folderId: r.homeNotes.id } })
  })

  it('approves a collision-labelled move and undoes it', async () => {
    const r = tree()
    r.agent.mockImplementationOnce(async req => answer(req.history, '', [{ name: 'move_meeting', args: { folder: 'Work/Notes' } }]))
    await r.api.ask(r.id, 'File this meeting under Notes', r.panel).done
    const turn = r.api.view(r.id)!.turns[0]
    expect(r.api.decideAction(r.id, turn.id, true)).toBe(true)
    expect(r.store.foldersOf(r.chip.id).map(f => f.id)).toEqual([r.workNotes.id])
    expect(r.api.undoAction(r.id, turn.id)).toBe(true)
    expect(r.store.foldersOf(r.chip.id)).toEqual([])
  })

  it('accepts a parent folder when the meeting sits in its subfolder, and refuses only direct membership', async () => {
    const r = tree()
    r.store.addToFolder(r.acme.id, r.chip.id)
    r.agent.mockImplementationOnce(async req => answer(req.history, '', [{ name: 'move_meeting', args: { folder: 'Work' } }]))
    await r.api.ask(r.id, 'File this meeting under Work', r.panel).done
    expect(pending(r)).toMatchObject({ call: { status: 'pending' }, action: { folderId: r.work.id } })
    r.store.addToFolder(r.work.id, r.chip.id)
    r.agent.mockImplementationOnce(async req => answer(req.history, '', [{ name: 'move_meeting', args: { folder: 'Work' } }]))
    await r.api.ask(r.id, 'File this meeting under Work', r.panel).done
    expect(r.api.view(r.id)!.turns.at(-1)!.answer).toContain('already in')
  })

  it('keeps flat folders working: a unique name stays a plain name', async () => {
    const r = renameRig(), solo = r.store.createFolder('Customers')
    r.store.createFolder('Archive')
    const turn = await askToMove(r)
    expect(turn.steps?.at(-1)).toMatchObject({ action: { folderId: solo.id, folderName: 'Customers' } })
  })
})
