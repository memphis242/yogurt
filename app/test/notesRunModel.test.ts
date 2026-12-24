import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../src/main/store'
import { hookNotes } from '../src/main/notes'
import { createNotesModel } from '../src/main/notes/model'
import { createNotesRouter } from '../src/main/notesAi/router'
import { NotesAiError } from '../src/main/notesAi/error'
import { createQueue } from '../src/main/notes/queue'
import { createFinishingPass } from '../src/main/finishingPass'
import { FOLLOW_UP_HEAD, type Llm } from '../src/main/notes/enhance'
import { gistPrompt } from '../src/main/notes/gist'
import type { Engine } from '../src/main/engine'

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close() })
it('loads a local choice through the same loader and restores the usual model for the next caller', async () => {
  const load = vi.fn(async () => ({ contextSize: 32000 }))
  const engine: Engine = { load, unload: async () => {}, count: async texts => texts.map(() => 1), preload: async () => 0, embed: async () => [], unloadEmbed: async () => {}, dispose: () => {}, onExit: () => {}, chat: async () => 'Notes' }
  const local = createNotesModel({ engine, modelPath: () => '/usual.gguf' })
  const router = createNotesRouter({ local, localReady: () => true, saved: () => undefined, provider: () => { throw new Error('Unexpected provider') } })
  await router.llm(undefined, { model: { spec: 'local:chosen', path: '/chosen.gguf' } })
  expect(local.loaded()).toBe('/chosen.gguf')
  expect(router.needsLoad()).toBe(true)
  const usual = await router.llm()
  expect(usual.modelSpec?.()).toBe('local:usual.gguf')
  expect(local.loaded()).toBe('/usual.gguf')
  expect(load.mock.calls).toHaveLength(2)
})
it('keeps a queued and paused summary choice, records it, and preserves it on editing and replacement', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yogurt-run-model-')); cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const store = openStore(join(dir, 'db')); cleanups.push(() => store.close())
  const m = store.createMeeting({ title: 'Sync', titleSource: 'user', state: 'done', startedAt: 1, endedAt: 2, attendees: [], eventId: null, app: null })
  store.setNotes(m.id, { mine: 'Ship Tuesday.' })
  let recording = true, defaultReady = false, pause = true
  const calls: string[] = []
  const answer = (name: string): Llm => ({ modelSpec: () => 'local:' + name, contextSize: 32000, count: async texts => texts.map(() => 1), chat: async (prompt, token) => {
    if (prompt.startsWith(FOLLOW_UP_HEAD) || prompt.startsWith(gistPrompt)) return 'NONE'
    calls.push(name)
    if (pause) { pause = false; recording = true; queue.recordingChanged(); return '' }
    token('## Plan\n- Ship Tuesday.'); return '## Plan\n- Ship Tuesday.'
  } })
  const local = { llm: async () => answer('usual'), needsLoad: () => false, loaded: () => undefined, unload: async () => {} }
  const router = createNotesRouter({ local, localReady: () => defaultReady, saved: () => undefined, provider: ai => answer(ai.kind) })
  const queue = createQueue({ recording: () => recording, smallMac: true, modelReady: router.ready })
  const notes = hookNotes({ store, queue, model: router, language: () => 'en', onStop: () => {}, transcribed: async () => {}, send: () => {}, changed: () => {} })
  cleanups.push(() => notes.stopGists())
  const done = notes.writeAgain(m.id, undefined, true, { model: { spec: 'claude', ai: { kind: 'claude' } } })
  expect(calls).toEqual([])
  recording = false; queue.recordingChanged()
  await vi.waitFor(() => expect(calls).toEqual(['claude']))
  recording = false; queue.recordingChanged(); await done
  expect(calls.length).toBeGreaterThanOrEqual(2)
  expect(calls.every(name => name === 'claude')).toBe(true)
  expect(store.notes(m.id)).toMatchObject({ enhanced: expect.stringContaining('Ship Tuesday.'), summaryModel: 'claude' })
  notes.setMine(m.id, 'Keep the model')
  expect(store.notes(m.id).summaryModel).toBe('claude')
  notes.setEnhanced(m.id, 'Edited')
  expect(store.notes(m.id).summaryModel).toBe('claude')
  await notes.writeAgain(m.id, undefined, true, { model: { spec: 'codex', ai: { kind: 'codex' } } })
  expect(store.notes(m.id).summaryModel).toBe('codex')
  notes.replace(m.id, 'enhanced', 'Replacement')
  expect(store.notes(m.id).summaryModel).toBe('codex')
  defaultReady = true; queue.modelArrived()
  await notes.writeAgain(m.id)
  expect(calls.at(-1)).toBe('usual')
  expect(store.notes(m.id).summaryModel).toBe('local:usual')
  expect(store.notes(m.id).summarizedAt).toBeGreaterThan(0)
})
it('a provider choice does not fall back silently or change the saved provider', async () => {
  const local = { llm: async () => { throw new Error('Unexpected local fallback') }, needsLoad: () => false, loaded: () => undefined, unload: async () => {} }
  const providers: string[] = []
  const router = createNotesRouter({ local, localReady: () => true, saved: () => ({ kind: 'codex' }), provider: ai => { providers.push(ai.kind); return { contextSize: 100, count: async () => [], chat: async () => ai.kind } } })
  expect(await (await router.llm(undefined, { model: { spec: 'claude', ai: { kind: 'claude' } } })).chat('question', () => {})).toBe('claude')
  expect(await (await router.llm()).chat('question', () => {})).toBe('codex')
  expect(providers).toEqual(['claude', 'codex'])
})

it('carries the summary choice through finishing a stopped transcript', () => {
  const finish = vi.fn(), model = { spec: 'claude', ai: { kind: 'claude' as const } }
  const pass = createFinishingPass({ store: { meeting: () => ({ transcriptionPending: true, transcriptionState: 'stopped', summaryManual: true } as ReturnType<ReturnType<typeof openStore>['meeting']>), updateMeeting: () => {} },
    recorded: async () => {}, stopTranscript: async () => {}, named: async () => {}, transcribe: () => true, changed: () => {},
    voices: { stop: async () => {}, run: async () => {}, forSummary: async () => {} }, finish })
  expect(pass.summarize('meeting', 'Keep it brief', { model })).toBe(true)
  expect(finish).not.toHaveBeenCalled()
  expect(pass.transcribed('meeting')).toBe(true)
  expect(finish).toHaveBeenCalledWith('meeting', expect.any(Promise), { note: 'Keep it brief', model })
})

it('saves the real default writer when a provider falls back to the local model', async () => {
  const store = openStore(':memory:'); cleanups.push(() => store.close())
  const m = store.createMeeting({ title: 'Sync', titleSource: 'user', state: 'done', startedAt: 1, endedAt: 2, attendees: [], eventId: null, app: null })
  store.setNotes(m.id, { mine: 'Ship Tuesday.' })
  const localAnswer: Llm = { modelSpec: () => 'local:backup', contextSize: 32000, count: async texts => texts.map(() => 1), chat: async (prompt, token) => {
    if (prompt.startsWith(FOLLOW_UP_HEAD) || prompt.startsWith(gistPrompt)) return 'NONE'
    token('## Plan\n- Ship Tuesday.'); return '## Plan\n- Ship Tuesday.'
  } }
  const router = createNotesRouter({ local: { llm: async () => localAnswer, needsLoad: () => false, loaded: () => undefined, unload: async () => {} }, localReady: () => true, saved: () => ({ kind: 'codex' }),
    provider: () => ({ ...localAnswer, chat: async () => { throw new NotesAiError('Gone', true) } }) })
  const queue = createQueue({ recording: () => false, smallMac: true, modelReady: router.ready })
  const notes = hookNotes({ store, queue, model: router, language: () => 'en', onStop: () => {}, transcribed: async () => {}, send: () => {}, changed: () => {} })
  cleanups.push(() => notes.stopGists())
  await notes.writeAgain(m.id)
  expect(store.notes(m.id)).toMatchObject({ summaryModel: 'local:backup', summarizedAt: expect.any(Number) })
  expect(store.notes(m.id).enhanced).toContain('Ship Tuesday.')
})
