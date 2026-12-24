import { afterEach, expect, it, vi } from 'vitest'
import type { Catalog } from '@yogurt/picker'
import catalog from '../../catalog/catalog.json'
import { localNotesSpec, speechModelId } from '../src/shared/modelIdentity'
import { createTranscriber, modelOfLine } from '../src/main/asr/transcribe'
import { hookTranscription, transcribeRecorded, settleTranscription, stopTranscriptionServer } from '../src/main/asr'
import type { WhisperServer } from '../src/main/asr/server'
import { openStore } from '../src/main/store'

vi.mock('../src/main/asr/aec3', () => ({ loadAec3: async () => {}, aec3: vi.fn(() => null) }))
const cleanups: Array<() => void> = []
afterEach(async () => { for (const close of cleanups.splice(0)) close(); await settleTranscription(2000); stopTranscriptionServer(); vi.unstubAllGlobals() })
const answer = () => new Response(JSON.stringify({ detected_language: 'english', detected_language_probability: 0.99, segments: [{ start: 0, end: 1, text: ' We ship Tuesday.' }] }))
it('maps catalog and custom file identities without a running app', () => {
  const c = catalog as unknown as Catalog, speech = c.asr[0], notes = c.models[0]
  expect(speechModelId('/models/' + new URL(speech.url).pathname.split('/').pop(), c)).toBe(speech.id)
  expect(speechModelId('C:\\models\\mine.bin', c)).toBe('file:mine.bin')
  expect(localNotesSpec('/models/' + new URL(notes.builds[0].url).pathname.split('/').pop(), c)).toBe('local:' + notes.id + (notes.builds.length > 1 ? '/' + notes.builds[0].quant : ''))
  expect(localNotesSpec('/models/mine.gguf', c)).toBe('local:mine.gguf')
})
it('keeps the successful fallback reader rather than the requested Parakeet model', async () => {
  const read = createTranscriber({ url: async () => 'http://speech', modelPath: () => '/actual.bin', language: () => 'en', fetchFn: async () => answer(),
    parakeet: { url: async () => { throw new Error('Unavailable') }, modelPath: () => '/requested.bin' } })
  const lines = await read({ track: 'them', startMs: 0, samples: new Float32Array(16000) })
  expect(lines).toHaveLength(1)
  expect(modelOfLine(lines[0])).toBe('/actual.bin')
})
it('records the default speech model and time when a real saved pipeline completes', async () => {
  const store = openStore(':memory:'); cleanups.push(() => store.close())
  const m = store.createMeeting({ title: 'Call', state: 'done', startedAt: 1, endedAt: 2001, eventId: null, app: null, attendees: [] })
  vi.stubGlobal('fetch', async () => answer())
  const server = { url: async () => 'http://speech', resetBudget: () => {}, gpuAgain: () => false, timeoutMs: () => 30000, timed: () => {}, tooSlow: false, cpuOnly: false, kill: () => {}, stop: async () => {} } as unknown as WhisperServer
  const close = hookTranscription({ store, modelPath: () => '/actual.bin', modelId: () => 'actual-default', server: () => server, send: () => {}, warn: () => {}, onStart: () => {}, onStop: () => {} })
  // Dispose the session hooks before closing the database.
  cleanups.unshift(close)
  async function* track() { yield Float32Array.from({ length: 16000 }, (_, i) => 0.3 * Math.sin(i / 10)); yield new Float32Array(16000) }
  const completed = vi.fn()
  expect(await transcribeRecorded(m.id, { them: track() }, undefined, { completed })).toBe(true)
  expect(completed).toHaveBeenCalledWith('actual-default', expect.any(Number))
  expect(store.segments(m.id).length).toBeGreaterThan(0)
})
