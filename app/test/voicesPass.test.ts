import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore, type Person, type Store } from '../src/main/store'
import { createQueue } from '../src/main/notes/queue'
import { hookVoices, VOICES_VERSION, VOICES_WAIT_MS, type TellApart } from '../src/main/voices'
import { passedMeetings } from '../src/main/voices/passed'
import { touchedMeetings } from '../src/main/voices/touched'
import { voiceModel } from '../src/main/voices/model'
import { nativeDir, workerEnv } from '../src/main/voices/process'
import type { DownloadDeps } from '../src/main/downloader'
import bundled from '../../catalog/catalog.json'
import licenses from '../../catalog/licenses.json'

// process.ts forks Electron's utility process; only its plain functions are tried here
vi.mock('electron', () => ({ utilityProcess: {} }))

const dirs: string[] = []
const stores: Store[] = []
afterEach(() => {
  stores.splice(0).forEach((s) => s.close())
  dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }))
})
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'yogurt-voices-')); dirs.push(d); return d }
const until = (check: () => void) => vi.waitFor(check, { timeout: 5000, interval: 10 })
const wait = (ms = 5) => new Promise((r) => setTimeout(r, ms))

/** two voices taking turns: the lines of the other side, each a voice of its own in turn */
const twoVoices: TellApart = async (request) => ({ turns: request.spans.map((s, i) => ({ ...s, voice: i % 2 })), voices: 2 })

function setup(o: { source?: string; attendees?: Person[]; ownEmail?: string; myNames?: string[]; tellApart?: TellApart; on?: () => boolean; model?: () => string | undefined; recording?: () => boolean; smallMac?: boolean; summaryWaitMs?: number; speakers?: Array<string | null>; room?: Array<string | null>; passed?: Map<string, number>; audio?: (track: string) => string | null; stopped?: (id: string) => boolean } = {}) {
  const store = openStore(join(tmp(), 'yogurt.db'))
  stores.push(store)
  const m = store.createMeeting({ title: 'Sync', startedAt: 1, endedAt: 2, eventId: o.ownEmail ? 'event' : null, ownEmail: o.ownEmail, app: null, attendees: o.attendees ?? [], state: 'stopped', ...(o.source ? { source: o.source } : {}) })
  const speakers = o.speakers ?? [null, null, null, null]
  store.addSegments([
    ...(o.room ? o.room.map((speaker, i) => ({ meetingId: m.id, track: 'me' as const, startMs: 100_000 + i * 2000, endMs: 101_800 + i * 2000, text: `Room line ${i + 1}.`, speaker })) : [{ meetingId: m.id, track: 'me' as const, startMs: 0, endMs: 900, text: 'Shall we start?', speaker: null }]),
    ...(o.room ? [] : speakers).map((speaker, i) => ({ meetingId: m.id, track: 'them' as const, startMs: 1000 + i * 2000, endMs: 2800 + i * 2000, text: `Line ${i + 1}.`, speaker })),
  ])
  const queue = createQueue({ recording: o.recording ?? (() => false), smallMac: o.smallMac ?? false })
  const changed: string[] = [], logs: string[] = [], after: string[] = []
  const passed = o.passed ?? new Map<string, number>()
  const caps = new Map<string, number | undefined>()
  const asked: Array<Parameters<TellApart>[0]> = []
  const tellApart: TellApart = (request, signal) => { asked.push(request); return (o.tellApart ?? twoVoices)(request, signal) }
  const voices = hookVoices({
    store, queue, on: o.on ?? (() => true), model: o.model ?? (() => '/models/voices/voice.onnx'), myNames: () => o.myNames ?? [],
    trackFile: (_id, track) => (o.audio ? o.audio(track) : `/meetings/${track}.ogg`), helper: () => '/bin/yogurt-audio', tellApart,
    passed: { version: (id) => passed.get(id), maxVoices: (id) => caps.get(id), add: (id, version, maxVoices) => { passed.set(id, version); caps.set(id, maxVoices) } }, meetings: () => store.meetings({ limit: 50 }).map((x) => x.id), touched: touchedMeetings(store.db),
    changed: (id) => changed.push(id), log: (s) => logs.push(s), summaryWaitMs: o.summaryWaitMs, after: (id) => after.push(id), stopped: o.stopped,
  })
  const them = () => store.segments(m.id).filter((s) => s.track === 'them').map((s) => s.speaker)
  const mic = () => store.segments(m.id).filter((s) => s.track === 'me').map((s) => s.speaker)
  return { store, m, queue, voices, changed, logs, asked, them, mic, passed, caps, after }
}

describe('telling the voices of a finished meeting apart', () => {
  // on call audio one voice can sound like two: numbering the lines the call app didn't name put Speaker 1 and Speaker 2
  // beside people it had named. A call that names people is left to its names.
  // #230: Zoom marked nobody talking all call, but showed who was unmuted. Each voice spoke while one person was
  // unmuted far more than usual, so it takes that name rather than a number.
  it('names a voice after the one person unmuted while it spoke, when the call app marked nobody talking', async () => {
    const halves: TellApart = async () => ({ turns: [{ startMs: 0, endMs: 25_000, voice: 0 }, { startMs: 25_000, endMs: 52_000, voice: 1 }], voices: 2 })
    const s = setup({ tellApart: halves, speakers: Array(26).fill(null) })
    s.store.saveRecordingSpeakers(s.m.id, [
      { ms: 0, speaking: [], participants: ['Ana Ruiz', 'Bo Park', 'Me Myself'], me: 'Me Myself', unmuted: ['Ana Ruiz', 'Me Myself'] },
      { ms: 25_000, speaking: [], participants: ['Ana Ruiz', 'Bo Park', 'Me Myself'], me: 'Me Myself', unmuted: ['Bo Park'] },
    ])
    await s.voices.run(s.m.id)
    expect(s.them().slice(0, 12)).toEqual(Array(12).fill('Ana Ruiz'))
    expect(s.them().slice(13)).toEqual(Array(13).fill('Bo Park'))
  })
  // a call whose app names people is never numbered; its names are checked against its voices instead (learned.ts)
  it('on a call where the call app named people, the voices are asked for names, and what they say is written', async () => {
    const s = setup({ speakers: ['Priya Nair', 'Dana Lund', 'Priya Nair', null], tellApart: async (r) => ({ turns: [], voices: 0,
      // the third line was Dana talking over Priya, the fourth was Priya
      named: [{ ...r.spans[2], name: 'Dana Lund', was: 'Priya Nair' }, { ...r.spans[3], name: 'Priya Nair', was: null }] }) })
    await s.voices.run(s.m.id)
    expect(s.asked[0]).toMatchObject({ file: '/meetings/them.ogg', names: ['Priya Nair', 'Dana Lund', 'Priya Nair', null] })
    expect(s.them()).toEqual(['Priya Nair', 'Dana Lund', 'Dana Lund', 'Priya Nair'])
    expect(s.changed).toEqual([s.m.id])
    // once: asked again, nothing is listened to
    await s.voices.run(s.m.id)
    expect(s.asked).toHaveLength(1)
  })
  it("the call's names take their last step once the voices are done, and when the voices are off", async () => {
    const s = setup({ speakers: ['Priya Nair', 'Dana Lund', null, null], tellApart: async () => { expect(s.after).toEqual([]); return { turns: [], voices: 0, named: [] } } })
    await s.voices.run(s.m.id)
    expect(s.asked).toHaveLength(1)
    expect(s.after).toEqual([s.m.id])
    const off = setup({ speakers: ['Priya Nair', null], on: () => false })
    await off.voices.run(off.m.id)
    expect(off.asked).toHaveLength(0)
    expect(off.after).toEqual([off.m.id])
  })
  it('a call from before is never checked by itself: it keeps the names it has', async () => {
    const s = setup({ speakers: ['Priya Nair', 'Dana Lund', 'Priya Nair', null] })
    s.voices.catchUp(); await wait(20)
    expect(s.asked).toHaveLength(0)
    expect(s.them()).toEqual(['Priya Nair', 'Dana Lund', 'Priya Nair', null])
  })
  it('a name that changed while the voices were listened to stands', async () => {
    let late!: () => void
    const s = setup({ speakers: ['Priya Nair', 'Dana Lund', null, null], tellApart: async (r) => { late(); return { turns: [], voices: 0, named: [{ ...r.spans[2], name: 'Priya Nair', was: null }, { ...r.spans[3], name: 'Dana Lund', was: null }] } } })
    late = () => s.store.setSegmentSpeakers([{ id: s.store.segments(s.m.id).filter((x) => x.track === 'them')[2].id, speaker: 'Ana Ruiz' }])
    await s.voices.run(s.m.id)
    expect(s.them()).toEqual(['Priya Nair', 'Dana Lund', 'Ana Ruiz', 'Dana Lund'])
  })
  it('nothing the voices say changes: the lines stay as they are, and no number is ever written', async () => {
    const s = setup({ speakers: ['Priya Nair', null, null, null], tellApart: async () => ({ turns: [], voices: 0, named: [] }) })
    await s.voices.run(s.m.id)
    expect(s.them()).toEqual(['Priya Nair', null, null, null])
    expect(s.changed).toEqual([])
  })
  it('and when the call app names someone while the voices are being told apart, nothing is labeled', async () => {
    let late!: () => void
    const s = setup({ tellApart: async (r, signal) => { late(); return twoVoices(r, signal) } })
    late = () => s.store.setSegmentSpeakers([{ id: s.store.segments(s.m.id).filter((x) => x.track === 'them')[1].id, speaker: 'Dana Lund' }])
    s.store.saveRecordingSpeakers(s.m.id, [{ ms: 0, speaking: [], participants: ['Dana Lund', 'Me Myself'], me: 'Me Myself', unmuted: ['Dana Lund'] }])
    await s.voices.run(s.m.id)
    expect(s.them()).toEqual([null, 'Dana Lund', null, null])
  })
  it('does nothing when it is turned off in Settings', async () => {
    const s = setup({ room: [null, null, null, null], on: () => false })
    await s.voices.run(s.m.id)
    await s.voices.forSummary(s.m.id)
    expect(s.asked).toEqual([])
    expect(s.mic()).toEqual([null, null, null, null])
  })
  it('does nothing until the voice model is on the computer, and holds nothing back for it', async () => {
    let model: string | undefined
    const s = setup({ room: [null, null, null, null], model: () => model })
    await s.voices.forSummary(s.m.id)
    expect(s.asked).toEqual([])
    expect(s.logs.join('\n')).toMatch(/voice model/)
    model = '/models/voices/voice.onnx'
    await s.voices.run(s.m.id)
    expect(s.mic()).toEqual(['Speaker 1', 'Speaker 2', 'Speaker 1', 'Speaker 2'])
  })
  it('does nothing while the meeting records, or when every line already has a name', async () => {
    const s = setup({ speakers: ['Priya Nair', 'Priya Nair'] })
    await s.voices.run(s.m.id)
    s.store.updateMeeting(s.m.id, { state: 'recording' })
    await s.voices.run(s.m.id)
    expect(s.asked).toEqual([])
  })
  it('asked for twice at once, it runs once', async () => {
    const s = setup({ room: [null, null, null, null] })
    await Promise.all([s.voices.run(s.m.id), s.voices.run(s.m.id), s.voices.forSummary(s.m.id)])
    expect(s.asked).toHaveLength(1)
  })
  it('goes through the model queue: never next to a notes job', async () => {
    const order: string[] = []
    let release!: () => void
    const s = setup({ room: [null, null, null, null], tellApart: async (r, signal) => { order.push('voices'); return twoVoices(r, signal) } })
    const summary = s.queue.enqueue(async () => { order.push('summary starts'); await new Promise<void>((r) => { release = r }); order.push('summary ends') }, 'enhance', 'other')
    const run = s.voices.run(s.m.id)
    await wait(20)
    expect(order).toEqual(['summary starts'])
    release(); await Promise.all([summary, run])
    expect(order).toEqual(['summary starts', 'summary ends', 'voices'])
  })
  it('on a small Mac a recording that starts stops it, and it runs again once the recording is over', async () => {
    let recording = false, tries = 0
    const stopped: boolean[] = []
    const s = setup({ room: [null, null, null, null], recording: () => recording, smallMac: true, tellApart: (r, signal) => new Promise((resolve, reject) => {
      if (++tries === 2) return resolve(twoVoices(r, signal))
      signal.addEventListener('abort', () => { stopped.push(true); reject(new Error('stopped')) })
    }) })
    const run = s.voices.run(s.m.id)
    await until(() => expect(tries).toBe(1))
    recording = true; s.queue.recordingChanged()
    await until(() => expect(stopped).toEqual([true]))
    expect(s.mic()).toEqual([null, null, null, null])
    recording = false; s.queue.recordingChanged()
    await run
    expect(tries).toBe(2)
    expect(s.mic()).toEqual(['Speaker 1', 'Speaker 2', 'Speaker 1', 'Speaker 2'])
  })
  it('a pass that fails is over, without throwing: the lines stay as they were', async () => {
    const s = setup({ room: [null, null, null, null], tellApart: async () => { throw new Error('the voices process ended (1)') } })
    await expect(s.voices.run(s.m.id)).resolves.toBeUndefined()
    await expect(s.voices.forSummary(s.m.id)).resolves.toBeUndefined()
    expect(s.mic()).toEqual([null, null, null, null])
  })
})

describe('a room heard on one microphone', () => {
  it('with two voices every one of them gets a number on the mic\'s lines: nobody is guessed to be You', async () => {
    const s = setup({ room: ['me', 'me', null, 'me'] })
    await s.voices.run(s.m.id)
    expect(s.mic()).toEqual(['Speaker 1', 'Speaker 2', 'Speaker 1', 'Speaker 2'])
    expect(s.asked[0]).toMatchObject({ file: '/meetings/me.ogg' })
    expect(s.logs.at(-1)).toMatch(/4 of 4 lines of the microphone \(a room\) named/)
  })
  it('with one voice the lines stay as they are', async () => {
    const s = setup({ room: ['me', 'me', 'me'], tellApart: async (r) => ({ turns: r.spans.map((x) => ({ ...x, voice: 0 })), voices: 1 }) })
    await s.voices.run(s.m.id)
    expect(s.mic()).toEqual(['me', 'me', 'me'])
  })
  it('a name the person gave a voice stands, and carries to the rest of that voice', async () => {
    const s = setup({ room: ['Dana Lund', 'me', 'Dana Lund', 'me', 'Dana Lund', 'me', 'me'], tellApart: async (r) => ({ turns: r.spans.map((x, i) => ({ ...x, voice: [0, 1, 0, 1, 0, 1, 0][i] })), voices: 2 }) })
    await s.voices.run(s.m.id)
    expect(s.mic()).toEqual(['Dana Lund', 'Speaker 1', 'Dana Lund', 'Speaker 1', 'Dana Lund', 'Speaker 1', 'Dana Lund'])
  })
  it('on a call the mic is always the person: only the other side is listened to, for the names Zoom gave', async () => {
    const s = setup()
    s.store.saveRecordingSpeakers(s.m.id, [{ ms: 0, speaking: [], participants: ['Ana Ruiz', 'Me Myself'], me: 'Me Myself', unmuted: ['Ana Ruiz'] }])
    await s.voices.run(s.m.id)
    expect(s.mic()).toEqual([null])
    expect(s.asked[0]).toMatchObject({ file: '/meetings/them.ogg' })
  })
})

describe('meetings recorded earlier are told apart by themselves', () => {
  it('once each, when their recording is still here, behind other work', async () => {
    const s = setup({ room: ['me', 'me', 'me', 'me'] })
    const order: string[] = []
    let release!: () => void
    const first = s.queue.enqueue(() => new Promise<void>((r) => { release = r }), 'chat')
    s.voices.catchUp()
    await wait(10)
    const summary = s.queue.enqueue(async () => { order.push(`summary before voices: ${s.mic()[0] === 'me'}`) }, 'enhance', 'other')
    release(); await Promise.all([first, summary]); await s.voices.settled(s.m.id)
    expect(order).toEqual(['summary before voices: true'])
    expect(s.mic()).toEqual(['Speaker 1', 'Speaker 2', 'Speaker 1', 'Speaker 2'])
    expect(s.passed.get(s.m.id)).toBe(VOICES_VERSION)
    // not again: the person may have put a line back since
    s.store.setSegmentSpeakers([{ id: s.store.segments(s.m.id)[0].id, speaker: 'me' }])
    s.voices.catchUp(); await wait(20)
    expect(s.asked).toHaveLength(1)
  })
  it('not when its recording is gone, the voice model is not here, or it is off', async () => {
    for (const o of [{ audio: () => null }, { model: () => undefined }, { on: () => false }]) {
      const s = setup({ room: ['me', 'me', 'me', 'me'], ...o })
      s.voices.catchUp(); await wait(20)
      expect(s.asked).toEqual([])
      expect(s.passed.size).toBe(0)
    }
  })
})

describe('a meeting told apart by an older pass gets its leftover lines filled in', () => {
  const redone = async (o: { room?: Array<string | null>; speakers?: Array<string | null> }, tellApart: TellApart) => {
    const passed = new Map<string, number>()
    const s = setup({ ...o, tellApart, passed })
    passed.set(s.m.id, VOICES_VERSION - 1)
    s.voices.catchUp()
    await wait(20); await s.voices.settled(s.m.id)
    return s
  }
  const voices = (order: number[], count = 2): TellApart => async (r) => ({ turns: r.spans.map((x, i) => ({ ...x, voice: order[i] })), voices: count })
  it('a line with no name gets the name the rest of its voice has; nothing that has a name changes', async () => {
    // the older pass left the short lines as the person's own; other lines have names from elsewhere
    const s = await redone({ room: ['Dana Lund', 'Speaker 2', 'me', 'Dana Lund', 'me', 'Speaker 2', 'Priya Nair', 'me'] }, voices([0, 1, 0, 0, 1, 1, 1, 1]))
    expect(s.mic()).toEqual(['Dana Lund', 'Speaker 2', 'Dana Lund', 'Dana Lund', 'Speaker 2', 'Speaker 2', 'Priya Nair', 'Speaker 2'])
    expect(s.passed.get(s.m.id)).toBe(VOICES_VERSION)
    expect(s.logs.at(-1)).toMatch(/only lines with no name were filled in/)
  })
  it('even when the pass hears the voices differently now: labels stay, and no new number appears', async () => {
    // three voices now where there were two: the third has no named line, so its lines stay as they are
    const s = await redone({ room: ['Speaker 1', 'Speaker 2', 'Speaker 1', 'me', 'me', 'me'] }, voices([1, 0, 1, 1, 2, 0], 3))
    expect(s.mic()).toEqual(['Speaker 1', 'Speaker 2', 'Speaker 1', 'Speaker 1', 'me', 'Speaker 2'])
  })
  it('one voice now: nothing is touched', async () => {
    const s = await redone({ room: ['Speaker 1', 'Speaker 2', 'me'] }, voices([0, 0, 0], 1))
    expect(s.mic()).toEqual(['Speaker 1', 'Speaker 2', 'me'])
    expect(s.passed.get(s.m.id)).toBe(VOICES_VERSION)
  })
  it("a call the call app named people on is left alone, numbers from an older pass and all", async () => {
    const s = await redone({ speakers: ['Priya Nair', 'Speaker 5', null, 'Speaker 5', null, 'Priya Nair'] }, voices([1, 0, 0, 0, 1, 1]))
    expect(s.asked).toEqual([])
    expect(s.them()).toEqual(['Priya Nair', 'Speaker 5', null, 'Speaker 5', null, 'Priya Nair'])
  })
  it('not while its recording is gone, and one told apart by this pass is left alone', async () => {
    const gone = setup({ room: ['Speaker 1', 'Speaker 2', 'me'], audio: () => null })
    gone.passed.set(gone.m.id, VOICES_VERSION - 1)
    gone.voices.catchUp(); await wait(20)
    expect(gone.asked).toEqual([])
    expect(gone.mic()).toEqual(['Speaker 1', 'Speaker 2', 'me'])
    const done = setup({ room: ['Speaker 1', 'Speaker 2', 'me'] })
    done.passed.set(done.m.id, VOICES_VERSION)
    done.voices.catchUp(); await wait(20)
    expect(done.asked).toEqual([])
  })
  it('the file of meetings told apart keeps the grouping each was done with; one written before that is an older one', () => {
    const file = join(tmp(), 'voices-passed.json')
    writeFileSync(file, JSON.stringify(['made-up-meeting-a', 'made-up-meeting-b']))
    const passed = passedMeetings(file)
    expect(passed.version('made-up-meeting-a')).toBe(1)
    expect(passed.version('made-up-meeting-c')).toBeUndefined()
    passed.add('made-up-meeting-a', 2); passed.add('made-up-meeting-c', 2)
    const again = passedMeetings(file)
    expect([again.version('made-up-meeting-a'), again.version('made-up-meeting-b'), again.version('made-up-meeting-c')]).toEqual([2, 1, 2])
    expect(again.maxVoices('made-up-meeting-a')).toBeUndefined()
    again.add('made-up-meeting-a', 2, 3)
    expect(passedMeetings(file).maxVoices('made-up-meeting-a')).toBe(3)
    again.add('made-up-meeting-a', 2, 1)
    expect(passedMeetings(file).maxVoices('made-up-meeting-a')).toBe(1)
    again.add('made-up-meeting-a', 2)
    expect(passedMeetings(file).maxVoices('made-up-meeting-a')).toBeUndefined()
    writeFileSync(file, JSON.stringify({ 'made-up-meeting-a': 2 }))
    expect(passedMeetings(file).version('made-up-meeting-a')).toBe(2)
    expect(passedMeetings(file).maxVoices('made-up-meeting-a')).toBeUndefined()
    expect(passedMeetings(join(tmp(), 'none.json')).version('x')).toBeUndefined()
  })
})

describe('the summary waits for the voices, but not for long', () => {
  it('two minutes at most', () => {
    expect(VOICES_WAIT_MS).toBe(2 * 60_000)
  })
  it('a slow pass is put behind the summary, and its labels land afterwards', async () => {
    const order: string[] = []
    let tries = 0
    const s = setup({ room: [null, null, null, null], summaryWaitMs: 30, tellApart: (r, signal) => new Promise((resolve, reject) => {
      order.push(`voices ${++tries}`)
      if (tries === 2) return resolve(twoVoices(r, signal))
      signal.addEventListener('abort', () => reject(new Error('stopped')))
    }) })
    await s.voices.forSummary(s.m.id)
    // the wait is over, the pass is not
    expect(s.mic()).toEqual([null, null, null, null])
    const summary = s.queue.enqueue(async () => { order.push('summary') }, 'enhance', s.m.id)
    await summary
    await s.voices.settled(s.m.id)
    expect(order).toEqual(['voices 1', 'summary', 'voices 2'])
    expect(s.mic()).toEqual(['Speaker 1', 'Speaker 2', 'Speaker 1', 'Speaker 2'])
  })
  it('a pass that never ends holds the summary back no longer than that', async () => {
    const s = setup({ room: [null, null, null, null], summaryWaitMs: 20, tellApart: () => new Promise(() => {}) })
    const before = Date.now()
    await s.voices.forSummary(s.m.id)
    expect(Date.now() - before).toBeLessThan(2000)
  })
  it('a quick pass is not waited on any longer than it takes', async () => {
    const s = setup({ room: [null, null, null, null], summaryWaitMs: 60_000 })
    await s.voices.forSummary(s.m.id)
    expect(s.mic()).toEqual(['Speaker 1', 'Speaker 2', 'Speaker 1', 'Speaker 2'])
  })
})

describe('the voice model', () => {
  const item = bundled.voices
  const deps = (o: { fail?: number } = {}) => {
    const asked: string[] = []
    let fail = o.fail ?? 0
    const download: DownloadDeps = {
      async download(url, dir, fileName) {
        asked.push(url)
        if (fail-- > 0) throw new Error('fetch failed')
        const { mkdirSync, writeFileSync } = await import('node:fs')
        mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, fileName), 'made-up weights')
      },
      hashFile: async () => item.sha256,
      freeDiskGB: async () => 500,
    }
    return { asked, download }
  }

  it('is pinned in the catalog like the other models: a URL, a sha256, its size, an allowed licence with its credit', () => {
    expect(item.url).toMatch(/^https:\/\/github\.com\/k2-fsa\/sherpa-onnx\/releases\/download\/[\w-]+\/nemo_en_titanet_large\.onnx$/)
    expect(item.sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(item.bytes).toBeGreaterThan(50e6)
    expect(item.license).toBe('CC-BY-4.0')
    expect(licenses).toContain(item.license)
    expect(item.attribution).toMatch(/TitaNet.*NVIDIA/)
    expect(item.attribution).toMatch(/CC BY 4\.0/)
    expect(item.attribution).toMatch(/converted/i)
  })
  it('no address or checksum is written into the code any more', () => {
    for (const f of ['index.ts', 'model.ts', 'process.ts', 'worker.ts']) {
      const src = readFileSync(join(__dirname, '../src/main/voices', f), 'utf8')
      expect(src).not.toMatch(/https?:\/\//)
      expect(src).not.toMatch(/[a-f0-9]{64}/)
    }
  })
  it('downloads in the background into the models folder, checked against its sha256, once', async () => {
    const dir = tmp(), d = deps()
    const model = voiceModel({ item, dir, download: d.download, on: () => true })
    expect(model.path()).toBeUndefined()
    await Promise.all([model.ensure(), model.ensure()])
    expect(d.asked).toEqual([item.url])
    expect(model.path()).toBe(join(dir, 'voices', 'nemo_en_titanet_large.onnx'))
    expect(existsSync(model.path()!)).toBe(true)
    await model.ensure()
    expect(d.asked).toHaveLength(1)
  })
  it('a download that fails is tried again', async () => {
    const d = deps({ fail: 2 })
    const model = voiceModel({ item, dir: tmp(), download: d.download, on: () => true, retryMs: [1] })
    await model.ensure()
    expect(d.asked).toHaveLength(3)
    expect(model.path()).toBeDefined()
  })
  it('nothing is downloaded while telling speakers apart is off, or when the catalog has no voice model', async () => {
    const d = deps()
    let on = false
    const model = voiceModel({ item, dir: tmp(), download: d.download, on: () => on })
    await model.ensure()
    expect(d.asked).toEqual([])
    on = true
    await model.ensure()
    expect(d.asked).toHaveLength(1)
    const none = voiceModel({ item: undefined, dir: tmp(), download: d.download, on: () => true })
    await none.ensure()
    expect(none.path()).toBeUndefined()
    expect(d.asked).toHaveLength(1)
  })
})

describe("the credit the voice model's licence asks for, and the code that runs it", () => {
  const root = join(__dirname, '../..')
  const licence = (f: string) => readFileSync(join(root, 'app/resources/licenses', f), 'utf8')
  it('the licences shipped with the app have the credit, the converted-weights note and the licence text', () => {
    const text = licence('titanet-large-CC-BY-4.0.txt')
    expect(text).toMatch(/TitaNet Large by NVIDIA/)
    expect(text).toMatch(/converted/i)
    expect(text).toContain('Creative Commons Attribution 4.0 International Public License')
  })
  it('sherpa-onnx and ONNX Runtime ship with their licences', () => {
    expect(licence('sherpa-onnx-Apache-2.0.txt')).toMatch(/Apache License\s+Version 2\.0/)
    expect(licence('onnxruntime-MIT.txt')).toMatch(/MIT License/)
    expect(licence('onnxruntime-MIT.txt')).toMatch(/Microsoft Corporation/)
  })
  it('the third-party notices and the README name them', () => {
    const notices = readFileSync(join(root, 'THIRD_PARTY_NOTICES.md'), 'utf8')
    expect(notices).toMatch(/TitaNet Large.*NVIDIA.*CC BY 4\.0/)
    expect(notices).toMatch(/sherpa-onnx/)
    expect(notices).toMatch(/ONNX Runtime/)
    expect(readFileSync(join(root, 'README.md'), 'utf8')).toMatch(/TitaNet Large \(NVIDIA, CC BY 4\.0\)/)
  })
})

describe("where the worker finds sherpa-onnx's libraries", () => {
  it('next to the addon, outside app.asar in a packaged app', () => {
    const resolve = (id: string) => `/opt/Yogurt/resources/app.asar/node_modules/${id}`
    expect(nativeDir('linux', 'x64', resolve)).toBe('/opt/Yogurt/resources/app.asar.unpacked/node_modules/sherpa-onnx-linux-x64')
    expect(nativeDir('win32', 'x64', resolve)).toMatch(/sherpa-onnx-win-x64$/)
    expect(nativeDir('linux', 'x64', () => { throw new Error('not installed') })).toBeUndefined()
  })
  it('Linux is told where they are; a Mac and Windows find them by themselves', () => {
    expect(workerEnv({ LD_LIBRARY_PATH: '/usr/lib' }, 'linux', '/x/sherpa').LD_LIBRARY_PATH).toBe('/x/sherpa:/usr/lib')
    expect(workerEnv({}, 'linux', '/x/sherpa').LD_LIBRARY_PATH).toBe('/x/sherpa')
    const env = { PATH: '/bin' }
    expect(workerEnv(env, 'darwin', '/x/sherpa')).toBe(env)
  })
})

describe('a call with attendees and no app names', () => {
  const attendees = [{ name: 'Ana Ruiz', email: null }, { name: 'Bo Park', email: null }, { name: 'Cy Lee', email: null }]
  it('a booked room on the invite is no one: the one person beside it is still the only other', async () => {
    const s = setup({ attendees: [attendees[0], { name: 'Board Room', email: 'c_188abc@resource.calendar.google.com' }], model: () => undefined, audio: () => { throw new Error('not needed') } })
    await s.voices.run(s.m.id)
    expect(s.them()).toEqual(Array(4).fill('Ana Ruiz'))
    expect(s.caps.get(s.m.id)).toBe(1)
  })
  it('with one other attendee uses their resolved display name without a model or audio', async () => {
    const s = setup({ attendees: [{ name: '', email: 'ana.ruiz@example.com' }], model: () => undefined, audio: () => { throw new Error('not needed') } })
    s.store.renameAttendee(s.m.id, 0, 'Ana Ruiz')
    await s.voices.run(s.m.id)
    expect(s.them()).toEqual(Array(4).fill('Ana Ruiz'))
    expect(s.mic()).toEqual([null])
    expect(s.asked).toEqual([])
    expect(s.caps.get(s.m.id)).toBe(1)
    expect(s.changed).toEqual([s.m.id])
  })
  it('excludes the own email first and otherwise the own names, with the people list comparisons', async () => {
    const byEmail = setup({ attendees: [{ name: 'A Different Name', email: ' ME@example.com ' }, attendees[0]], ownEmail: 'me@example.com', model: () => undefined })
    const byName = setup({ attendees: [{ name: '  ME MYSELF  ', email: null }, attendees[0]], myNames: ['Me Myself'], model: () => undefined })
    for (const s of [byEmail, byName]) {
      await s.voices.run(s.m.id)
      expect(s.them()).toEqual(Array(4).fill('Ana Ruiz'))
      expect(s.asked).toEqual([])
    }
    // a different address is someone else even with the same display name
    const different = setup({ attendees: [{ name: 'Me Myself', email: 'other@example.com' }, attendees[0]], ownEmail: 'me@example.com', myNames: ['Me Myself'] })
    await different.voices.run(different.m.id)
    expect(different.asked[0].maxVoices).toBe(2)
  })
  it('an attendee without a usable name gives nothing, even with Zoom unmuted data', async () => {
    const s = setup({ attendees: [{ name: ' ', email: null }] })
    s.store.saveRecordingSpeakers(s.m.id, [{ ms: 0, speaking: [], participants: ['Ana Ruiz'], me: null, unmuted: ['Ana Ruiz'] }])
    await s.voices.run(s.m.id)
    expect(s.them()).toEqual(Array(4).fill(null))
    expect(s.asked).toEqual([])
  })
  it('one other attendee names numbered lines too when no saved cap is known', async () => {
    const s = setup({ attendees: attendees.slice(0, 1), speakers: ['Speaker 7', null, 'Speaker 8', null], model: () => undefined })
    await s.voices.run(s.m.id)
    expect(s.them()).toEqual(Array(4).fill('Ana Ruiz'))
    expect(s.asked).toEqual([])
  })
  it('a list containing only the person using Yogurt supplies no head count', async () => {
    const s = setup({ attendees: [{ name: 'Me Myself', email: null }], myNames: ['Me Myself'] })
    await s.voices.run(s.m.id)
    expect(s.them()).toEqual(Array(4).fill(null))
    expect(s.asked).toEqual([])
  })
  it('the setting and the end of the meeting still gate the single name', async () => {
    const off = setup({ attendees: attendees.slice(0, 1), on: () => false })
    const recording = setup({ attendees: attendees.slice(0, 1) })
    recording.store.updateMeeting(recording.m.id, { state: 'recording' })
    const prepared = setup({ attendees: attendees.slice(0, 1) })
    prepared.store.updateMeeting(prepared.m.id, { state: 'prepared' })
    for (const s of [off, recording, prepared]) {
      await s.voices.run(s.m.id)
      expect(s.them()).toEqual(Array(4).fill(null))
      expect(s.asked).toEqual([])
    }
  })
  it('with two or more others numbers voices and sends their count as a cap', async () => {
    for (const count of [2, 3]) {
      const s = setup({ attendees: attendees.slice(0, count) })
      await s.voices.run(s.m.id)
      expect(s.them()).toEqual(['Speaker 1', 'Speaker 2', 'Speaker 1', 'Speaker 2'])
      expect(s.asked[0]).toMatchObject({ file: '/meetings/them.ogg', maxVoices: count })
      expect(new Set(s.them()).size).toBeLessThanOrEqual(count)
      expect(s.caps.get(s.m.id)).toBe(count)
      expect(s.mic()).toEqual([null])
    }
  })
  it('with one voice heard keeps its lines unnamed, however many others are listed', async () => {
    const s = setup({ attendees, tellApart: async r => ({ turns: r.spans.map(s => ({ ...s, voice: 0 })), voices: 1 }) })
    await s.voices.run(s.m.id)
    expect(s.them()).toEqual(Array(4).fill(null))
    expect(s.caps.get(s.m.id)).toBe(3)
  })
  it('a real name from the call stands, and that call receives no cap', async () => {
    const s = setup({ attendees, speakers: ['Ana Ruiz', null, 'Speaker 3', null] })
    await s.voices.run(s.m.id)
    expect(s.asked).toEqual([])
    expect(s.them()).toEqual(['Ana Ruiz', null, 'Speaker 3', null])
  })
  it('a real name arriving during the pass stands', async () => {
    const s = setup({ attendees, tellApart: async (r, signal) => {
      s.store.setSegmentSpeakers([{ id: s.store.segments(s.m.id).find(l => l.track === 'them')!.id, speaker: 'Ana Ruiz' }])
      return twoVoices(r, signal)
    } })
    await s.voices.run(s.m.id)
    expect(s.them()).toEqual(['Ana Ruiz', null, null, null])
    expect(s.passed.has(s.m.id)).toBe(false)
  })
  it('an attendee cap changed during listening waits for a pass with that cap', async () => {
    let change = true
    const s = setup({ attendees, tellApart: async (r, signal) => {
      if (change) { change = false; s.store.updateMeeting(s.m.id, { attendees: attendees.slice(0, 2) }) }
      return twoVoices(r, signal)
    } })
    await s.voices.run(s.m.id)
    expect(s.them()).toEqual(Array(4).fill(null))
    expect(s.passed.has(s.m.id)).toBe(false)
    await s.voices.run(s.m.id)
    expect(s.asked.map(r => r.maxVoices)).toEqual([3, 2])
    expect(s.them()).toEqual(['Speaker 1', 'Speaker 2', 'Speaker 1', 'Speaker 2'])
    expect(s.caps.get(s.m.id)).toBe(2)
  })
  it('a changed cap with just one voice heard clears the old numbers', async () => {
    const s = setup({ attendees, speakers: ['Speaker 7', 'Speaker 8', null, null], tellApart: async r => ({ turns: r.spans.map(s => ({ ...s, voice: 0 })), voices: 1 }) })
    s.passed.set(s.m.id, VOICES_VERSION); s.caps.set(s.m.id, 4)
    await s.voices.run(s.m.id)
    expect(s.them()).toEqual(Array(4).fill(null))
    expect(s.caps.get(s.m.id)).toBe(3)
  })
  it('Zoom unmuted names still apply over the numbered voices', async () => {
    const halves: TellApart = async () => ({ turns: [{ startMs: 0, endMs: 25_000, voice: 0 }, { startMs: 25_000, endMs: 52_000, voice: 1 }], voices: 2 })
    const s = setup({ attendees, tellApart: halves, speakers: Array(26).fill(null) })
    s.store.saveRecordingSpeakers(s.m.id, [
      { ms: 0, speaking: [], participants: attendees.map(a => a.name), me: null, unmuted: ['Ana Ruiz'] },
      { ms: 25_000, speaking: [], participants: attendees.map(a => a.name), me: null, unmuted: ['Bo Park', 'Cy Lee'] },
    ])
    await s.voices.run(s.m.id)
    expect(s.asked[0].maxVoices).toBe(3)
    expect(s.them().slice(0, 12)).toEqual(Array(12).fill('Ana Ruiz'))
    expect(s.them().slice(13)).toEqual(Array(13).fill('Speaker 1'))
  })
  it('removing the head count still allows Zoom unmuted naming, without a cap', async () => {
    const halves: TellApart = async () => ({ turns: [{ startMs: 0, endMs: 25_000, voice: 0 }, { startMs: 25_000, endMs: 52_000, voice: 1 }], voices: 2 })
    const s = setup({ tellApart: halves, speakers: Array(26).fill(null) })
    s.passed.set(s.m.id, VOICES_VERSION); s.caps.set(s.m.id, 3)
    s.store.saveRecordingSpeakers(s.m.id, [
      { ms: 0, speaking: [], participants: attendees.map(a => a.name), me: null, unmuted: ['Ana Ruiz'] },
      { ms: 25_000, speaking: [], participants: attendees.map(a => a.name), me: null, unmuted: ['Bo Park', 'Cy Lee'] },
    ])
    await s.voices.run(s.m.id)
    expect(s.asked[0].maxVoices).toBeUndefined()
    expect(s.them().slice(0, 12)).toEqual(Array(12).fill('Ana Ruiz'))
    expect(s.them().slice(13)).toEqual(Array(13).fill(null))
    expect(s.caps.get(s.m.id)).toBeUndefined()
  })
  it('rooms and uploaded files keep numbering without a cap, regardless of attendees', async () => {
    const room = setup({ room: [null, null, null, null], attendees: attendees.slice(0, 1) })
    const upload = setup({ source: 'audio-file', attendees: attendees.slice(0, 1) })
    for (const s of [room, upload]) {
      await s.voices.run(s.m.id)
      expect(s.asked[0].maxVoices).toBeUndefined()
      expect(s.caps.get(s.m.id)).toBeUndefined()
      expect(s === room ? s.mic() : s.them()).toEqual(['Speaker 1', 'Speaker 2', 'Speaker 1', 'Speaker 2'])
    }
  })
})

describe('a call with no other attendees listed', () => {
  it('with no app names is left alone: nothing is listened to, nothing labeled', async () => {
    const s = setup()
    await s.voices.run(s.m.id)
    expect(s.asked).toEqual([])
    expect(s.them()).toEqual([null, null, null, null])
    expect(s.changed).toEqual([])
  })
  it('Zoom showing who was unmuted still names a voice, and a voice no one fits stays as it is, without a number', async () => {
    const halves: TellApart = async () => ({ turns: [{ startMs: 0, endMs: 25_000, voice: 0 }, { startMs: 25_000, endMs: 52_000, voice: 1 }], voices: 2 })
    const s = setup({ tellApart: halves, speakers: Array(26).fill(null) })
    // Ana alone unmuted for the first voice; for the second, two people: no one fits
    s.store.saveRecordingSpeakers(s.m.id, [
      { ms: 0, speaking: [], participants: ['Ana Ruiz', 'Bo Park', 'Cy Lee', 'Me Myself'], me: 'Me Myself', unmuted: ['Ana Ruiz', 'Me Myself'] },
      { ms: 25_000, speaking: [], participants: ['Ana Ruiz', 'Bo Park', 'Cy Lee', 'Me Myself'], me: 'Me Myself', unmuted: ['Bo Park', 'Cy Lee'] },
    ])
    await s.voices.run(s.m.id)
    expect(s.them().slice(0, 12)).toEqual(Array(12).fill('Ana Ruiz'))
    expect(s.them().slice(13)).toEqual(Array(13).fill(null))
  })
  it('a room on one microphone is still told apart with numbers', async () => {
    const s = setup({ room: [null, null, null, null] })
    await s.voices.run(s.m.id)
    expect(s.mic()).toEqual(['Speaker 1', 'Speaker 2', 'Speaker 1', 'Speaker 2'])
  })
})

// #328: an uploaded recording is one file with no call behind it (a voice memo of a room), stored on the other side's
// track. It is told apart with numbers like a room on one microphone, not left alone like a call.
describe('an uploaded audio file', () => {
  it('gets its voices numbered, though its lines sit on the other side\'s track', async () => {
    const s = setup({ source: 'audio-file' })
    await s.voices.run(s.m.id)
    expect(s.asked[0]).toMatchObject({ file: '/meetings/them.ogg' })
    expect(s.them()).toEqual(['Speaker 1', 'Speaker 2', 'Speaker 1', 'Speaker 2'])
  })
})

describe('stopping a meeting\'s voices pass', () => {
  /** a pass that takes as long as it is let, and ends when it is told to */
  const held = () => {
    const signals: AbortSignal[] = []
    let release!: () => void
    const free = new Promise<void>((resolve) => { release = resolve })
    const tellApart: TellApart = async (request, signal) => {
      signals.push(signal)
      await Promise.race([free, new Promise<never>((_r, reject) => signal.addEventListener('abort', () => reject(new Error('stopped'))))])
      return { turns: [], voices: 0, named: [{ ...request.spans[2], name: 'Dana Lund', was: null }] }
    }
    return { tellApart, signals, release }
  }
  // a call whose app named two people and left two lines open: its voices are asked who said those
  const speakers = ['Priya Nair', 'Dana Lund', null, null]

  it('ends it at once: no name is written, what follows the pass does not run, and it can be run again later', async () => {
    const h = held()
    const s = setup({ speakers, tellApart: h.tellApart })
    const run = s.voices.run(s.m.id)
    await vi.waitFor(() => expect(h.signals).toHaveLength(1))
    await s.voices.stop(s.m.id)
    expect(h.signals[0].aborted).toBe(true)
    await run
    expect(s.them()).toEqual(speakers)
    expect(s.after).toEqual([])
    expect(s.passed.has(s.m.id)).toBe(false)
    expect(s.queue.busy()).toBe(false)
    // asked for again (the person continued): the whole pass, and what follows it
    h.release()
    await s.voices.run(s.m.id)
    expect(h.signals).toHaveLength(2)
    expect(s.them()).toEqual(['Priya Nair', 'Dana Lund', 'Dana Lund', null])
    expect(s.after).toEqual([s.m.id])
  })

  it('stopped in the moment it was asked for, before it began, it never begins', async () => {
    const s = setup({ speakers })
    const run = s.voices.run(s.m.id)
    await s.voices.stop(s.m.id)
    await run
    expect(s.asked).toEqual([])
    expect(s.after).toEqual([])
  })

  it('a meeting whose transcript the person stopped is left alone: not told apart when asked, nor when catching up', async () => {
    let stopped = true
    const s = setup({ speakers, stopped: () => stopped })
    await s.voices.run(s.m.id)
    s.voices.catchUp()
    await wait(20)
    expect(s.asked).toEqual([])
    expect(s.after).toEqual([])
    expect(s.them()).toEqual(speakers)
    stopped = false
    await s.voices.run(s.m.id)
    expect(s.asked).toHaveLength(1)
    expect(s.after).toEqual([s.m.id])
  })

  it('stopping a meeting with no pass running does nothing', async () => {
    const s = setup({ speakers })
    await s.voices.stop(s.m.id)
    await s.voices.run(s.m.id)
    expect(s.after).toEqual([s.m.id])
  })
})
