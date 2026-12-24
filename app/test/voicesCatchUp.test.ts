import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore, type Store } from '../src/main/store'
import { createQueue } from '../src/main/notes/queue'
import { hookVoices, VOICES_VERSION, type TellApart } from '../src/main/voices'
import { touchedMeetings } from '../src/main/voices/touched'
import { LABEL, unnamed } from '../src/main/voices/assign'
import { unmutedPoints } from '../src/main/voices/unmuted'
import { inRoom, micBlank } from '../src/shared/micVoice'

const dirs: string[] = []
const stores: Store[] = []
afterEach(() => {
  vi.restoreAllMocks()
  stores.splice(0).forEach((s) => s.close())
  dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }))
})
const until = (check: () => void) => vi.waitFor(check, { timeout: 5000, interval: 10 })

type Names = Array<string | null>
const unmutedOne = [{ ms: 0, speaking: [], participants: ['Ana Ruiz', 'Me Myself'], me: 'Me Myself', unmuted: ['Ana Ruiz'] }]

/** a library on a real database, the catch-up over it, and how often each meeting's lines were read */
function rig(o: { remember?: boolean; pause?: () => Promise<unknown>; log?: (line: string) => void } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'yogurt-catchup-'))
  dirs.push(dir)
  const store = openStore(join(dir, 'yogurt.db'))
  stores.push(store)
  const linesOf = store.segments.bind(store)
  const reads = new Map<string, number>()
  vi.spyOn(store, 'segments').mockImplementation((id, opts) => { reads.set(id, (reads.get(id) ?? 0) + 1); return linesOf(id, opts) })
  const passed = new Map<string, number>(), recordings = new Set<string>(), asked: string[] = []
  const caps = new Map<string, number | undefined>()
  const set = { on: true, model: '/models/voices/voice.onnx' as string | undefined, names: ['Me Myself'] }
  let at = 0
  /** a finished meeting: the mic's lines and the other side's, each with the name it has (null: none) */
  const meeting = (lines: { mic?: Names; them?: Names; hidden?: Names }, m: { source?: string; recording?: boolean } = {}) => {
    const made = store.createMeeting({ title: 'Sync', startedAt: ++at, endedAt: at + 1, eventId: null, app: null, attendees: [], state: 'stopped', ...(m.source ? { source: m.source } : {}) })
    const line = (track: 'me' | 'them', hidden: boolean) => (speaker: string | null, i: number) => ({ meetingId: made.id, track, startMs: (track === 'me' ? 0 : 500) + i * 2000, endMs: 1800 + i * 2000, text: `Line number ${i + 1} of this side.`, speaker, ...(hidden ? { hidden } : {}) })
    store.addSegments([...(lines.mic ?? []).map(line('me', false)), ...(lines.them ?? []).map(line('them', false)), ...(lines.hidden ?? []).map(line('me', true))])
    if (m.recording !== false) { recordings.add(`${made.id}:me`); recordings.add(`${made.id}:them`) }
    return made.id
  }
  const trackFile = (id: string, track: 'me' | 'them') => (recordings.has(`${id}:${track}`) ? `${id}/${track}.ogg` : null)
  const twoVoices: TellApart = async (request) => { asked.push(request.file.split('/')[0]); return { turns: request.spans.map((s, i) => ({ ...s, voice: i % 2 })), voices: 2 } }
  const voices = hookVoices({
    store, queue: createQueue({ recording: () => false, smallMac: false }), on: () => set.on, model: () => set.model, myNames: () => set.names,
    trackFile, helper: () => '/bin/yogurt-audio', tellApart: twoVoices, log: o.log ?? (() => {}),
    passed: { version: (id) => passed.get(id), maxVoices: (id) => caps.get(id), add: (id, version, maxVoices) => { passed.set(id, version); caps.set(id, maxVoices) } },
    meetings: () => store.finishedIds(1000), changed: () => {},
    ...(o.remember === false ? {} : { touched: touchedMeetings(store.db) }), ...(o.pause ? { pause: o.pause } : {}),
  })
  /**
   * The catch-up as it was before it remembered anything: every finished meeting read in full, every time. What it
   * would tell apart now is what the catch-up must tell apart.
   */
  const reference = () => store.meetings({ limit: 1000 }).filter((m) => m.state === 'stopped' || m.state === 'done').map((m) => m.id).filter((id) => {
    if ((passed.get(id) ?? 0) >= VOICES_VERSION) return false
    const all = linesOf(id), room = inRoom(all), track = room ? 'me' : 'them'
    const lines = all.filter((s) => s.track === track)
    const given = (speaker: string | null) => (unnamed(speaker) || LABEL.test(speaker!) ? null : speaker)
    const named = !room && lines.some((s) => !unnamed(s.speaker) && !LABEL.test(s.speaker!))
    const numbers = room || store.meeting(id)?.source === 'audio-file'
    const learns = named && !numbers && passed.get(id) === undefined && new Set(lines.map((s) => given(s.speaker)).filter(Boolean)).size >= 2
    const open = room ? micBlank : unnamed
    const due = learns || (!named && lines.some((s) => open(s.speaker)) && (numbers || unmutedPoints(store.recordingSpeakers(id), set.names).some((u) => u.open?.length)))
    return due && !learns && !!trackFile(id, track)
  })
  /** one catch-up, and everything it started done: the meetings it told apart, and the ones whose lines it read */
  const catchUp = async () => {
    const expected = reference().sort(), before = asked.length, read = new Map(reads)
    // a pass the queue stopped for the next one starts over, so a meeting can be asked for more than once
    const told = () => [...new Set(asked.slice(before))].sort()
    await voices.catchUp()
    await until(() => expect(told()).toEqual(expected))
    await Promise.all(expected.map((id) => voices.settled(id)))
    return { told: told(), expected, read: [...reads].filter(([id, n]) => n > (read.get(id) ?? 0)).map(([id]) => id) }
  }
  return { store, voices, meeting, reads, passed, caps, recordings, asked, set, linesOf, catchUp, reference }
}

/** the kinds of meeting the catch-up has nothing to do for */
const nothingToDo = (r: ReturnType<typeof rig>) => ({
  // a call nobody was named on, and the call app never showed who was unmuted
  unnamedCall: r.meeting({ mic: [null], them: [null, null, null, null] }),
  // a call the call app named people on: its names are checked when the call ends, never later
  namedCall: r.meeting({ mic: [null], them: ['Priya Nair', 'Dana Lund', null, null] }),
  oneNameCall: r.meeting({ mic: [null], them: ['Priya Nair', null, null, null] }),
  // a room whose lines all have a name already
  namedRoom: r.meeting({ mic: ['Speaker 1', 'Speaker 2', 'Speaker 1'] }),
  // a room with lines to name, but its recording is gone
  roomNoRecording: r.meeting({ mic: ['me', 'me', 'me', 'me'] }, { recording: false }),
})

describe('the catch-up on earlier meetings reads a meeting it has nothing to do for once', () => {
  it('however often it runs: nothing of the meeting is read the second and third time', async () => {
    const r = rig()
    const ids = Object.values(nothingToDo(r))
    expect((await r.catchUp()).read.sort()).toEqual([...ids].sort())
    for (const id of ids) expect(r.reads.get(id)).toBe(1)
    for (let i = 0; i < 2; i++) expect(await r.catchUp()).toEqual({ told: [], expected: [], read: [] })
    expect(r.asked).toEqual([])
  })
  it('meetings that are due are told apart as before, and the ones beside them are left unread afterwards', async () => {
    const r = rig()
    const quiet = Object.values(nothingToDo(r))
    const room = r.meeting({ mic: ['me', 'me', 'me', 'me'] })
    const upload = r.meeting({ mic: [], them: [null, null, null, null] }, { source: 'audio-file' })
    const first = await r.catchUp()
    expect(first.told).toEqual([room, upload].sort())
    expect(r.linesOf(room).map((s) => s.speaker)).toEqual(['Speaker 1', 'Speaker 2', 'Speaker 1', 'Speaker 2'])
    expect(r.linesOf(upload).map((s) => s.speaker)).toEqual(['Speaker 1', 'Speaker 2', 'Speaker 1', 'Speaker 2'])
    expect(r.passed.get(room)).toBe(VOICES_VERSION)
    const second = await r.catchUp()
    expect(second).toEqual({ told: [], expected: [], read: [] })
    for (const id of quiet) expect(r.reads.get(id)).toBe(1)
  })
  it('a look at one meeting reads its lines once', async () => {
    const r = rig()
    const { unnamedCall } = nothingToDo(r)
    await r.voices.run(unnamedCall)
    expect(r.reads.get(unnamedCall)).toBe(1)
    // told apart: once to see it is due, once when its turn comes, once after listening (a name may have come meanwhile)
    const room = r.meeting({ mic: ['me', 'me', 'me', 'me'] })
    await r.voices.run(room)
    expect(r.asked).toEqual([room])
    expect(r.reads.get(room)).toBe(3)
  })
  it('nothing is remembered when nobody says which meetings were written to', async () => {
    const r = rig({ remember: false })
    const ids = Object.values(nothingToDo(r))
    await r.catchUp(); await r.catchUp()
    for (const id of ids) expect(r.reads.get(id)).toBe(2)
  })
})

describe('what was found out about a meeting stops counting when the meeting changes', () => {
  type Rig = ReturnType<typeof rig>
  const mic = (r: Rig, id: string) => r.linesOf(id, { hidden: true }).filter((s) => s.track === 'me')
  const them = (r: Rig, id: string) => r.linesOf(id).filter((s) => s.track === 'them')
  const changes: Array<[string, (r: Rig) => string, (r: Rig, id: string) => void]> = [
    ['a line with no name is added', (r) => nothingToDo(r).namedRoom,
      (r, id) => r.store.addSegments([{ meetingId: id, track: 'me', startMs: 9000, endMs: 9900, text: 'One more thing.', speaker: null }])],
    ["a line's name is taken off", (r) => nothingToDo(r).namedRoom, (r, id) => r.store.setSegmentSpeakers([{ id: mic(r, id)[0].id, speaker: 'me' }])],
    ['a hidden line is shown again', (r) => r.meeting({ mic: ['Speaker 1', 'Speaker 2'], hidden: ['me'] }), (r, id) => r.store.showSegments(id)],
    ["the other side's lines are deleted: it was a room", (r) => r.meeting({ mic: ['me', 'me'], them: [null, null, null] }), (r, id) => r.store.deleteSegments(them(r, id).map((s) => s.id))],
    ["the other side's lines are hidden as echo: it was a room", (r) => r.meeting({ mic: ['me', 'me'], them: [null, null, null] }), (r, id) => r.store.hideSegments(them(r, id).map((s) => s.id))],
    ['its transcript is replaced', (r) => nothingToDo(r).namedRoom, (r, id) => {
      r.store.addTranscriptionDraft(id, [0, 1, 2].map((i) => ({ meetingId: id, track: 'me' as const, startMs: i * 2000, endMs: i * 2000 + 1800, text: `Read again, line ${i + 1}.`, speaker: null })))
      r.store.commitTranscriptionDraft(id)
    }],
    ['its lines are written by something else on the same database (a backup coming in)', (r) => nothingToDo(r).namedRoom,
      (r, id) => { r.store.db.prepare("UPDATE segments SET speaker = 'me' WHERE meeting_id = ?").run(id) }],
    ['its lines move to the mic by something else on the same database', (r) => nothingToDo(r).unnamedCall,
      (r, id) => { r.store.db.prepare("UPDATE segments SET track = 'me', speaker = 'me' WHERE meeting_id = ?").run(id) }],
    ['who was unmuted on the call is saved', (r) => nothingToDo(r).unnamedCall, (r, id) => r.store.saveRecordingSpeakers(id, unmutedOne)],
    ['its recording is found after all', (r) => nothingToDo(r).roomNoRecording, (r, id) => { r.recordings.add(`${id}:me`) }],
  ]
  it.each(changes)('%s: it is told apart now', async (_name, make, change) => {
    const r = rig()
    const id = make(r)
    const other = r.meeting({ mic: [null], them: [null, null] })
    expect((await r.catchUp()).told).toEqual([])
    expect((await r.catchUp()).read).toEqual([])
    change(r, id)
    const after = await r.catchUp()
    expect(after.expected).toEqual([id])
    expect(after.told).toEqual([id])
    // the meeting beside it was not written to: it stays unread
    expect(r.reads.get(other)).toBe(1)
    expect(await r.catchUp()).toEqual({ told: [], expected: [], read: [] })
  })
  it('a recording that is still missing is looked for again without reading the meeting', async () => {
    const r = rig()
    const { roomNoRecording } = nothingToDo(r)
    await r.catchUp(); await r.catchUp(); await r.catchUp()
    expect(r.reads.get(roomNoRecording)).toBe(1)
    // the other side's recording is not the one a room needs
    r.recordings.add(`${roomNoRecording}:them`)
    expect((await r.catchUp()).told).toEqual([])
    expect(r.reads.get(roomNoRecording)).toBe(1)
  })
  it('back from the Trash, a meeting is read again; in the Trash it is left alone', async () => {
    const r = rig()
    const { namedRoom, unnamedCall } = nothingToDo(r)
    await r.catchUp()
    r.store.trashMeeting(namedRoom)
    // its name comes off while it is in the Trash
    r.store.setSegmentSpeakers([{ id: r.linesOf(namedRoom)[0].id, speaker: 'me' }])
    expect(await r.catchUp()).toEqual({ told: [], expected: [], read: [] })
    r.store.restoreMeeting(namedRoom)
    expect((await r.catchUp()).told).toEqual([namedRoom])
    // trashed and brought back between two catch-ups, with nothing else changed: read again all the same
    r.store.trashMeeting(unnamedCall); r.store.restoreMeeting(unnamedCall)
    expect((await r.catchUp()).read).toEqual([unnamedCall])
  })
  it('a recording carried on and stopped again is read again', async () => {
    const r = rig()
    const { namedRoom } = nothingToDo(r)
    await r.catchUp()
    r.store.updateMeeting(namedRoom, { state: 'recording' })
    expect((await r.catchUp()).read).toEqual([])
    r.store.updateMeeting(namedRoom, { state: 'stopped' })
    expect((await r.catchUp()).read).toEqual([namedRoom])
  })
  it('asked for by name, a meeting is looked at whatever was found out before, and read again by the next catch-up', async () => {
    const r = rig()
    const { unnamedCall } = nothingToDo(r)
    await r.catchUp()
    await r.voices.run(unnamedCall)
    expect(r.reads.get(unnamedCall)).toBe(2)
    expect((await r.catchUp()).read).toEqual([unnamedCall])
  })
  it('another voice model, the setting turned off and on, or another name for the person: every meeting is read again', async () => {
    const r = rig()
    const ids = Object.values(nothingToDo(r)).sort()
    await r.catchUp()
    r.set.model = '/models/voices/another.onnx'
    expect((await r.catchUp()).read.sort()).toEqual(ids)
    expect((await r.catchUp()).read).toEqual([])
    r.set.on = false
    await r.voices.catchUp()
    r.set.on = true
    expect((await r.catchUp()).read.sort()).toEqual(ids)
    r.set.model = undefined
    await r.voices.catchUp()
    r.set.model = '/models/voices/another.onnx'
    expect((await r.catchUp()).read.sort()).toEqual(ids)
    expect((await r.catchUp()).read).toEqual([])
  })
  it("the person's own name changes: someone unmuted on a call was not them after all, and the call is told apart", async () => {
    const r = rig()
    r.set.names = ['Me Myself', 'Ana Ruiz']
    const call = r.meeting({ mic: [null], them: [null, null, null, null] })
    r.store.saveRecordingSpeakers(call, unmutedOne)
    expect((await r.catchUp()).told).toEqual([])
    r.set.names = ['Me Myself']
    expect((await r.catchUp()).told).toEqual([call])
  })
  it('what does not change what was found out leaves the meeting unread: another meeting written to, a line retimed, an echo mark', async () => {
    const r = rig()
    const { namedRoom, unnamedCall } = nothingToDo(r)
    await r.catchUp()
    r.store.addSegments([{ meetingId: unnamedCall, track: 'them', startMs: 9000, endMs: 9900, text: 'One more thing.', speaker: null }])
    r.store.db.prepare('UPDATE segments SET start_ms = start_ms + 5, end_ms = end_ms + 5, echo_confident = 1 WHERE meeting_id = ?').run(namedRoom)
    expect((await r.catchUp()).read).toEqual([unnamedCall])
    expect(r.reads.get(namedRoom)).toBe(1)
  })
})

describe('attendee changes make an unnamed call due again', () => {
  const attendees = [{ name: 'Ana Ruiz', email: null }, { name: 'Bo Park', email: null }, { name: 'Cy Lee', email: null }]
  const speakers = (r: ReturnType<typeof rig>, id: string) => r.linesOf(id).filter(s => s.track === 'them').map(s => s.speaker)
  const sweep = async (r: ReturnType<typeof rig>, id: string) => { await r.voices.catchUp(); await r.voices.settled(id) }
  it('a call remembered with no work becomes numbered when attendees are added, then stays done', async () => {
    const r = rig(), id = r.meeting({ mic: [null], them: [null, null, null, null] })
    await sweep(r, id)
    expect(r.asked).toEqual([])
    r.store.updateMeeting(id, { attendees })
    await sweep(r, id)
    expect(speakers(r, id)).toEqual(['Speaker 1', 'Speaker 2', 'Speaker 1', 'Speaker 2'])
    expect(r.caps.get(id)).toBe(3)
    expect(r.asked).toEqual([id])
    await sweep(r, id)
    expect(r.asked).toEqual([id])
  })
  it('a changed cap replaces numbers, including one name without the model, but never a real name', async () => {
    const r = rig(), id = r.meeting({ mic: [null], them: ['Speaker 7', 'Speaker 8', null, null] })
    r.passed.set(id, VOICES_VERSION); r.caps.set(id, 3)
    r.store.updateMeeting(id, { attendees: attendees.slice(0, 2) })
    await sweep(r, id)
    expect(speakers(r, id)).toEqual(['Speaker 1', 'Speaker 2', 'Speaker 1', 'Speaker 2'])
    expect(r.caps.get(id)).toBe(2)
    expect(r.asked).toEqual([id])
    r.set.model = undefined
    r.store.updateMeeting(id, { attendees: attendees.slice(0, 1) })
    await sweep(r, id)
    expect(speakers(r, id)).toEqual(Array(4).fill('Ana Ruiz'))
    expect(r.caps.get(id)).toBe(1)
    expect(r.asked).toEqual([id])
    r.store.updateMeeting(id, { attendees })
    await sweep(r, id)
    expect(speakers(r, id)).toEqual(Array(4).fill('Ana Ruiz'))
    expect(r.asked).toEqual([id])
  })
  it('a real name beside old numbers is left alone when the cap changes', async () => {
    const r = rig(), id = r.meeting({ mic: [null], them: ['Dana Lund', 'Speaker 7', null, null] })
    r.passed.set(id, VOICES_VERSION); r.caps.set(id, 3)
    r.store.updateMeeting(id, { attendees: attendees.slice(0, 2) })
    await sweep(r, id)
    expect(speakers(r, id)).toEqual(['Dana Lund', 'Speaker 7', null, null])
    expect(r.asked).toEqual([])
  })
  it('a changed cap waits for the recording to be here', async () => {
    const r = rig(), id = r.meeting({ mic: [null], them: ['Speaker 7', 'Speaker 8', null, null] }, { recording: false })
    r.passed.set(id, VOICES_VERSION); r.caps.set(id, 3)
    r.store.updateMeeting(id, { attendees: attendees.slice(0, 2) })
    await sweep(r, id)
    expect(r.asked).toEqual([])
    expect(r.caps.get(id)).toBe(3)
    r.recordings.add(`${id}:them`)
    await sweep(r, id)
    expect(r.asked).toEqual([id])
    expect(r.caps.get(id)).toBe(2)
  })
  it('a current pass saved before caps were kept is redone with the new head count', async () => {
    const r = rig(), id = r.meeting({ mic: [null], them: ['Speaker 7', 'Speaker 8', null, null] })
    r.passed.set(id, VOICES_VERSION)
    r.store.updateMeeting(id, { attendees })
    await sweep(r, id)
    expect(speakers(r, id)).toEqual(['Speaker 1', 'Speaker 2', 'Speaker 1', 'Speaker 2'])
    expect(r.caps.get(id)).toBe(3)
  })
  it('removing all attendees keeps the lines and records that there is no cap', async () => {
    const r = rig(), id = r.meeting({ mic: [null], them: ['Speaker 1', 'Speaker 2', null, null] })
    r.passed.set(id, VOICES_VERSION); r.caps.set(id, 2)
    await sweep(r, id)
    expect(speakers(r, id)).toEqual(['Speaker 1', 'Speaker 2', null, null])
    expect(r.caps.get(id)).toBeUndefined()
    expect(r.asked).toEqual([])
  })
  it('a change of the own address also changes the head count', async () => {
    const r = rig(), id = r.meeting({ mic: [null], them: ['Speaker 1', 'Speaker 2', null, null] })
    r.store.updateMeeting(id, { eventId: 'event', attendees: [{ name: 'Ana Ruiz', email: 'ana@example.com' }, { name: 'Me Myself', email: 'me@example.com' }] })
    r.passed.set(id, VOICES_VERSION); r.caps.set(id, 2)
    r.store.updateMeeting(id, { ownEmail: 'me@example.com' })
    await sweep(r, id)
    expect(speakers(r, id)).toEqual(Array(4).fill('Ana Ruiz'))
    expect(r.caps.get(id)).toBe(1)
    expect(r.asked).toEqual([])
  })
})

describe('the catch-up goes through a long list a few meetings at a time', () => {
  /** a clock that only moves when a meeting is read: 4 ms each */
  const slow = (r: ReturnType<typeof rig>) => {
    let now = 0
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const read = vi.mocked(r.store.segments).getMockImplementation()!
    vi.mocked(r.store.segments).mockImplementation((id, o) => { now += 4; return read(id, o) })
  }
  it('the thread is given back between slices, and the call returns before the list is done', async () => {
    let pauses = 0
    const r = rig({ pause: async () => { pauses++ } })
    const ids = Array.from({ length: 30 }, () => r.meeting({ mic: [null], them: [null, null] }))
    slow(r)
    const done = r.voices.catchUp()
    // 10 ms a slice, 4 ms a meeting: three meetings, then the thread is given back
    expect(r.reads.size).toBe(3)
    await done
    expect(r.reads.size).toBe(ids.length)
    expect(pauses).toBe(10)
    // nothing left to read: no slice is needed the next time
    await r.voices.catchUp()
    expect(pauses).toBe(10)
    for (const id of ids) expect(r.reads.get(id)).toBe(1)
  })
  it('asked for again while it runs, it is one catch-up: no meeting is read twice', async () => {
    const r = rig({ pause: () => new Promise((done) => setImmediate(done)) })
    const ids = Array.from({ length: 12 }, () => r.meeting({ mic: [null], them: [null, null] }))
    slow(r)
    const first = r.voices.catchUp(), second = r.voices.catchUp(), third = r.voices.catchUp()
    expect(second).toBe(first)
    expect(third).toBe(first)
    await first
    for (const id of ids) expect(r.reads.get(id)).toBe(1)
  })
  it('a meeting that becomes due while it runs is told apart by the round that follows', async () => {
    let r!: ReturnType<typeof rig>, room = '', asks = 0
    r = rig({ pause: async () => {
      // the newest meeting was read first; now a line of it loses its name, and the catch-up is asked for again
      if (asks++) return
      r.store.setSegmentSpeakers([{ id: r.linesOf(room)[0].id, speaker: 'me' }])
      void r.voices.catchUp()
    } })
    for (let i = 0; i < 8; i++) r.meeting({ mic: [null], them: [null, null] })
    room = r.meeting({ mic: ['Speaker 1', 'Speaker 2', 'Speaker 1'] })
    slow(r)
    await r.voices.catchUp()
    await until(() => expect(r.asked).toEqual([room]))
    await r.voices.settled(room)
  })
  it('a meeting moved to the Trash while it runs is not told apart', async () => {
    let r!: ReturnType<typeof rig>, oldest = '', trashed = false
    r = rig({ pause: async () => { if (!trashed) { trashed = true; r.store.trashMeeting(oldest) } } })
    // due, with its recording, and last in the list (the oldest)
    oldest = r.meeting({ mic: ['me', 'me', 'me', 'me'] })
    for (let i = 0; i < 8; i++) r.meeting({ mic: [null], them: [null, null] })
    slow(r)
    await r.voices.catchUp()
    await new Promise((done) => setTimeout(done, 30))
    expect(r.asked).toEqual([])
    expect(r.reads.get(oldest)).toBeUndefined()
    r.store.restoreMeeting(oldest)
    expect((await r.catchUp()).told).toEqual([oldest])
  })
  it('another voice model while it runs: it stops there, and the round that was asked for goes over every meeting', async () => {
    let r!: ReturnType<typeof rig>, changed = false
    r = rig({ pause: async () => {
      if (changed) return
      changed = true
      r.set.model = '/models/voices/another.onnx'
      void r.voices.catchUp()
    } })
    const ids = Array.from({ length: 9 }, () => r.meeting({ mic: [null], them: [null, null] }))
    slow(r)
    await r.voices.catchUp()
    // the three read before the model changed are read again with it; the rest once
    expect(ids.map((id) => r.reads.get(id)).sort()).toEqual([1, 1, 1, 1, 1, 1, 2, 2, 2])
    expect((await r.catchUp()).read).toEqual([])
  })
  it('it says how much it read, in counts, and says nothing when it read nothing', async () => {
    const said: string[] = []
    const r = rig({ log: (line) => said.push(line) })
    nothingToDo(r)
    const room = r.meeting({ mic: ['me', 'me', 'me', 'me'] })
    await r.catchUp()
    expect(said[0]).toMatch(/^voices: catch-up read 6 of 6 earlier meetings in \d+ ms, giving the thread back \d+ times; 1 to tell apart$/)
    const lines = said.length
    await r.catchUp()
    expect(said.slice(lines).filter((line) => line.includes('catch-up'))).toEqual([])
    expect(r.passed.get(room)).toBe(VOICES_VERSION)
  })
  it('turned off while it runs, it stops there', async () => {
    let r!: ReturnType<typeof rig>
    r = rig({ pause: async () => { r.set.on = false } })
    for (let i = 0; i < 9; i++) r.meeting({ mic: ['me', 'me', 'me', 'me'] })
    slow(r)
    const done = r.voices.catchUp()
    await done
    // the first slice only: three meetings read
    expect(r.reads.size).toBe(3)
  })
})
