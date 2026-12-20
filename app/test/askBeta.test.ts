import { afterEach, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { openStore, type Store } from '../src/main/store'
import { Library } from '../src/main/library/store'
import { hookConversations } from '../src/main/library/conversations'
import { createIndexer } from '../src/main/library/indexer'
import { createEmbedder } from '../src/main/library/embedder'
import { createQueue } from '../src/main/notes/queue'
import { FakeEngine } from '../src/main/notes/fake'
import { BETA_FEATURES } from '../src/shared/beta'
import type { Llm } from '../src/main/notes/enhance'
import type { ConversationView } from '../src/shared/types'

const stores: Store[] = []
afterEach(() => stores.splice(0).forEach(s => s.close()))
async function rig(initial: boolean | undefined, held = false, scoped = false) {
  const store = openStore(':memory:'); stores.push(store)
  const library = new Library(store.db), now = new Date(2026, 10, 25, 12).getTime()
  const meeting = store.createMeeting({ title: 'Standup', startedAt: now - 60000, endedAt: now, attendees: [], state: 'done', eventId: null, app: null })
  store.setNotes(meeting.id, { enhanced: 'The paper guide is ready.' })
  store.addSegments([{ meetingId: meeting.id, track: 'them', speaker: null, text: 'The paper guide is ready.', startMs: 0, endMs: 1000 }])
  const embedder = createEmbedder({ engine: new FakeEngine(), modelPath: () => undefined, id: 'fake', dims: 768 })
  const queue = createQueue({ recording: () => false, smallMac: false })
  const indexer = createIndexer({ store, library, embedder, queue })
  await indexer.schedule()
  const settings = initial === undefined ? {} : { askAgent: initial }
  let release = () => {}, started = () => {}
  const began = new Promise<void>(resolve => { started = resolve })
  const wait = held ? new Promise<void>(resolve => { release = resolve }) : Promise.resolve()
  const chat = vi.fn< Llm['chat']>(async (_prompt, token) => { started(); await wait; token('The paper guide is ready. [1]'); return 'The paper guide is ready. [1]' })
  const agent = vi.fn<NonNullable<Llm['agent']>>(async req => { started(); await wait; return { text: 'The paper guide is ready. [1]', calls: [], history: req.history, read: 10, written: 10 } })
  const views: ConversationView[] = []
  const deps = { store, library, indexer, embedder, queue, model: { llm: async () => ({ readAhead: async () => {}, contextSize: 32768, count: async (texts: string[]) => texts.map(s => Math.ceil(s.length / 4)), chat, agent }) },
    send: (v: ConversationView) => views.push(v), sendList: () => {}, waitsForMeeting: () => false, waitsForModel: () => false, now: () => now, betaEnabled: () => settings.askAgent === true, agentEnabled: () => true }
  const api = hookConversations(deps), id = library.current(scoped ? [{ kind: 'meeting', id: meeting.id }] : [], true)
  return { api, id, settings, chat, agent, began, release, views, deps, library }
}
it.each([undefined, false, true])('routes Ask through the single Beta choice %s', async enabled => {
  const r = await rig(enabled)
  await r.api.ask(r.id, 'What was Standup about today?').done
  expect(r.agent).toHaveBeenCalledTimes(enabled ? 1 : 0)
  expect(r.chat).toHaveBeenCalledTimes(enabled ? 0 : 1)
  expect(r.api.view(r.id)?.turns[0]).toMatchObject({ askBeta: enabled === true, status: 'done', answer: 'The paper guide is ready. [1]' })
})
it.each([false, true])('holds mode %s through a mid-answer toggle and uses the new setting next', async enabled => {
  const r = await rig(enabled, true)
  const task = r.api.ask(r.id, 'What was Standup about today?')
  await r.began
  r.settings.askAgent = !enabled; r.api.refresh()
  expect(r.api.view(r.id)).toMatchObject({ askBeta: enabled, turns: [{ askBeta: enabled, status: 'answering' }] })
  r.release(); await task.done
  expect(r.api.view(r.id)?.turns[0]).toMatchObject({ askBeta: enabled, status: 'done', answer: 'The paper guide is ready. [1]' })
  await r.api.ask(r.id, 'What was Standup about today?').done
  expect(r.api.view(r.id)?.turns[1]).toMatchObject({ askBeta: !enabled, status: 'done' })
  expect(r.agent).toHaveBeenCalledTimes(1); expect(r.chat).toHaveBeenCalledTimes(1)
  const reopened = hookConversations(r.deps)
  expect(reopened.view(r.id)?.turns.map(t => t.askBeta)).toEqual([enabled, !enabled])
})
it('keeps main single-meeting Ask when off and uses the approved scoped agent when on', async () => {
  for (const enabled of [false, true]) {
    const r = await rig(enabled, false, true)
    await r.api.ask(r.id, 'What was Standup about today?').done
    expect(r.agent).toHaveBeenCalledTimes(enabled ? 1 : 0)
    expect(r.chat).toHaveBeenCalledTimes(enabled ? 0 : 1)
  }
})
it('keeps small-model Ask on the one-shot path with the Beta presentation', async () => {
  const r = await rig(true)
  const api = hookConversations({ ...r.deps, agentEnabled: () => false })
  await api.ask(r.id, 'What was Standup about today?').done
  expect(r.agent).not.toHaveBeenCalled(); expect(r.chat).toHaveBeenCalledOnce()
  expect(api.view(r.id)?.turns[0].askBeta).toBe(true)
})
it('Ask uses tool calls for everyone: no Beta switch for it, and settings saved with one are ignored', () => {
  expect(BETA_FEATURES.some(f => (f.key as string) === 'askAgent')).toBe(false)
  const source = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8')
  expect(source).toContain('betaEnabled: () => true,')
  // the stand-in model of test mode makes no tool calls, so tests ask the one-shot way it can answer; so does another
  // AI picked for notes (Settings → Models): tools need this computer's model
  expect(source).toContain('agentEnabled: () => !isFake() && model.local() && agentEnabled(')
  expect(source).not.toContain("'askAgent'")
  expect(source).not.toContain('YOGURT_ASK_AGENT')
})

it.each([[false, false], [false, true], [true, true]])('saves follow-ups immediately and answers them in order with completed history (improved %s, scoped %s)', async (enabled, scoped) => {
  const r = await rig(enabled, true, scoped)
  const questions = ['What was Standup about today?', 'What was decided at Standup today?', 'What is left from Standup today?']
  const first = r.api.ask(r.id, questions[0])
  await r.began
  r.api.draft(r.id, questions[1])
  const second = r.api.ask(r.id, questions[1])
  const third = r.api.ask(r.id, questions[2])
  const waiting = r.api.view(r.id)!
  expect(waiting.draft).toBe('')
  expect(waiting.turns.map(t => t.status)).toEqual(['answering', 'waiting', 'waiting'])
  expect(r.library.turns(r.id).map(t => t.question)).toEqual(questions)
  expect(waiting.turns[1].scope).toEqual(waiting.turns[0].scope)
  expect(enabled ? r.agent : r.chat).toHaveBeenCalledOnce()
  expect(() => r.api.context(r.id, [])).toThrow('current answer')
  expect(() => r.api.regenerate(r.id, waiting.turns[1].id)).toThrow()
  r.api.draft(r.id, 'Unsent draft')
  r.release()
  await Promise.all([first.done, second.done, third.done])
  const prompts = enabled ? r.agent.mock.calls.map(([req]) => JSON.stringify(req.history)) : r.chat.mock.calls.map(([prompt]) => prompt)
  expect(prompts).toHaveLength(3)
  expect(prompts[1]).toContain(questions[0])
  expect(prompts[1]).toContain('The paper guide is ready.')
  expect(prompts[1]).not.toContain(questions[2])
  expect(prompts[2]).toContain(questions[1])
  const saved = hookConversations(r.deps).view(r.id)!
  expect(saved.turns.map(t => t.status)).toEqual(['done', 'done', 'done'])
  expect(saved.turns.map(t => t.id)).toEqual(waiting.turns.map(t => t.id))
  expect(saved.draft).toBe('Unsent draft')
})

it('interrupts for the oldest queued turn once, even if a second click arrives after it starts', async () => {
  const r = await rig(true, true, true)
  const first = r.api.ask(r.id, 'What was Standup about today?')
  await r.began
  const second = r.api.ask(r.id, 'What was decided at Standup today?')
  const third = r.api.ask(r.id, 'What is left from Standup today?')
  r.api.draft(r.id, 'Unsent draft')
  const [, oldest, later] = r.api.view(r.id)!.turns
  r.api.stop(r.id, later.id)
  expect(r.agent.mock.calls[0][2]?.aborted).toBe(false)
  r.api.stop(r.id, oldest.id)
  expect(r.agent.mock.calls[0][2]?.aborted).toBe(true)
  await vi.waitFor(() => expect(r.agent).toHaveBeenCalledTimes(2))
  expect(r.api.view(r.id)!.turns.map(t => t.status)).toEqual(['stopped', 'answering', 'waiting'])
  r.api.stop(r.id, oldest.id)
  r.release()
  await Promise.all([first.done, second.done, third.done])
  expect(r.agent).toHaveBeenCalledTimes(3)
  const view = r.api.view(r.id)!
  expect(view.turns.map(t => t.status)).toEqual(['stopped', 'done', 'done'])
  expect(view.draft).toBe('Unsent draft')
})

it.each(['stop', 'fail', 'delete', 'forget'])('settles follow-ups after %s without using an unfinished answer', async end => {
  const r = await rig(false, false, true)
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  r.chat.mockImplementationOnce(async (_prompt, token) => {
    token('Unfinished sentence')
    await held
    if (end === 'fail') throw new Error('Interrupted')
    return 'Late answer'
  })
  const first = r.api.ask(r.id, 'First question?')
  await vi.waitFor(() => expect(r.chat).toHaveBeenCalledOnce())
  const second = r.api.ask(r.id, 'Next question?')
  if (end === 'stop') r.api.stop(r.id)
  if (end === 'delete') r.api.remove(r.id)
  if (end === 'forget') r.api.forgetMeeting(r.api.view(r.id)!.chips[0].id)
  release()
  await Promise.all([first.done, second.done])
  if (end === 'delete' || end === 'forget') {
    expect(r.chat).toHaveBeenCalledOnce()
    expect(r.api.view(r.id)?.turns.map(t => t.status)).toEqual(end === 'delete' ? undefined : ['stopped', 'stopped'])
  } else {
    expect(r.api.view(r.id)?.turns.map(t => t.status)).toEqual([end === 'stop' ? 'stopped' : 'failed', 'done'])
    expect(r.chat.mock.calls[1][0]).not.toMatch(/First question|Unfinished sentence|Late answer/)
  }
})
