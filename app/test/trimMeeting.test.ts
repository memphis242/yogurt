import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore, type Store } from '../src/main/store'
import { keepOnlyNotes, trimMeeting } from '../src/main/trimMeeting'
import { oggOpus } from './fixtures/oggOpus'
import { oggPages, silentOpusPacket } from '../src/main/audioTrim'

const dirs: string[] = []
const stores: Store[] = []
afterEach(() => { for (const s of stores.splice(0)) s.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
const voice = (i: number) => { const p = new Uint8Array(30).fill(i & 0xff); p[0] = 9 << 3; return p }

function setup(o: { files?: Record<string, Uint8Array | string>; state?: 'done' | 'recording'; busy?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'yogurt-trim-')); dirs.push(root)
  const store = openStore(join(root, 'yogurt.db')); stores.push(store)
  const m = store.createMeeting({ title: 'Sync', startedAt: 1, endedAt: 2, eventId: null, app: null, attendees: [], state: o.state ?? 'done' })
  store.addSegments([0, 1, 2, 3, 4].map((i) => ({ meetingId: m.id, track: 'them' as const, startMs: i * 1000, endMs: i * 1000 + 900, text: `line ${i} secret${i}`, speaker: null })))
  store.setNotes(m.id, { mine: 'my notes', enhanced: 'the summary' })
  const dir = join(root, 'meetings', m.id)
  mkdirSync(dir, { recursive: true })
  const files = o.files ?? { 'them.ogg': oggOpus(Array.from({ length: 250 }, (_, i) => voice(i)), { preSkip: 0 }), 'me.ogg': oggOpus(Array.from({ length: 250 }, (_, i) => voice(i)), { preSkip: 0 }) }
  for (const [f, b] of Object.entries(files)) {
    mkdirSync(join(dir, f, '..'), { recursive: true })
    writeFileSync(join(dir, f), b)
  }
  const changed: string[] = []
  const d = { store, dirOf: () => dir, busy: () => !!o.busy, settle: vi.fn(async () => {}), changed: (id: string) => { changed.push(id) } }
  return { store, m, dir, d, changed }
}
const lines = (store: Store, id: string) => store.segments(id, { hidden: true }).map((s) => s.text)
const silentPackets = (bytes: Uint8Array) => {
  const silent = silentOpusPacket(960, false)
  let n = 0
  for (const p of oggPages(bytes).slice(2)) { let at = 0; for (const l of p.lacing) { const b = p.body.subarray(at, at + l); at += l; if (b.length === silent.length && b.every((x, i) => x === silent[i])) n++ } }
  return n
}

describe('removing a part of a meeting', () => {
  it('the lines overlapping the stretch go, both tracks are silent there, the notes stay, and the rest keeps its time', async () => {
    const { store, m, dir, d, changed } = setup({ files: {
      'them.ogg': oggOpus(Array.from({ length: 250 }, (_, i) => voice(i)), { preSkip: 0 }),
      'me.ogg': oggOpus(Array.from({ length: 250 }, (_, i) => voice(i)), { preSkip: 0 }),
      'voices.cache': 'x', 'them.f32': 'x', 'original/them.ogg': 'x',
    } })
    const r = await trimMeeting(m.id, 1500, 3000, d)
    expect(r).toEqual({ result: 'trimmed', lines: 2, tracks: 2 })
    expect(lines(store, m.id)).toEqual(['line 0 secret0', 'line 3 secret3', 'line 4 secret4'])
    expect(store.segments(m.id).map((s) => s.startMs)).toEqual([0, 3000, 4000])
    expect(silentPackets(readFileSync(join(dir, 'them.ogg')))).toBe(75)
    expect(silentPackets(readFileSync(join(dir, 'me.ogg')))).toBe(75)
    expect(store.notes(m.id)).toMatchObject({ mine: 'my notes', enhanced: 'the summary' })
    expect(store.search('secret1', 10)).toEqual([])
    expect(readdirSync(dir).sort()).toEqual(['me.ogg', 'them.ogg'])
    expect(changed).toEqual([m.id])
    expect(d.settle).toHaveBeenCalledOnce()
  })
  it('is not done until its search pieces are made again (what went is gone from search first)', async () => {
    const { m, d } = setup()
    let rechunked = false
    d.changed = async () => { await new Promise((r) => setTimeout(r, 5)); rechunked = true }
    await trimMeeting(m.id, 1500, 3000, d)
    expect(rechunked).toBe(true)
  })
  it('refuses, changing nothing, while it records, for a Mac recording (AAC), and for one not joined yet', async () => {
    const rec = setup({ state: 'recording' })
    expect(await trimMeeting(rec.m.id, 0, 1000, rec.d)).toEqual({ result: 'recording' })
    const busy = setup({ busy: true })
    expect(await trimMeeting(busy.m.id, 0, 1000, busy.d)).toEqual({ result: 'recording' })
    const mac = setup({ files: { 'them.m4a': 'aac', 'me.ogg': oggOpus([voice(1)]) } })
    const before = readFileSync(join(mac.dir, 'me.ogg'))
    expect(await trimMeeting(mac.m.id, 0, 1000, mac.d)).toEqual({ result: 'audio-format' })
    expect(readFileSync(join(mac.dir, 'me.ogg'))).toEqual(before)
    expect(lines(mac.store, mac.m.id)).toHaveLength(5)
    const parts = setup({ files: { 'them.ogg': oggOpus([voice(1)]), 'them.1.ogg': oggOpus([voice(1)]), 'part.1.json': '{}' } })
    expect(await trimMeeting(parts.m.id, 0, 1000, parts.d)).toEqual({ result: 'failed' })
    expect(lines(parts.store, parts.m.id)).toHaveLength(5)
  })
  it('a track that is not readable leaves every track and line as it was', async () => {
    const t = setup({ files: { 'them.ogg': oggOpus(Array.from({ length: 100 }, (_, i) => voice(i))), 'me.ogg': 'not ogg' } })
    const before = readFileSync(join(t.dir, 'them.ogg'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await trimMeeting(t.m.id, 0, 1000, t.d)).toEqual({ result: 'failed' })
    expect(readFileSync(join(t.dir, 'them.ogg'))).toEqual(before)
    expect(lines(t.store, t.m.id)).toHaveLength(5)
  })
  it('rejects a stretch that is not one, and a meeting that is not there', async () => {
    const t = setup()
    for (const [a, b] of [[1000, 1000], [2000, 1000], [-1, 5], [NaN, 5], ['0', 5], [0, Infinity]] as const) {
      expect(await trimMeeting(t.m.id, a, b, t.d)).toEqual({ result: 'missing' })
    }
    expect(await trimMeeting('00000000-0000-4000-8000-000000000000', 0, 1, t.d)).toEqual({ result: 'missing' })
    expect(lines(t.store, t.m.id)).toHaveLength(5)
  })
  it('a meeting without a recording only loses the lines', async () => {
    const t = setup({ files: {} })
    expect(await trimMeeting(t.m.id, 0, 1500, t.d)).toEqual({ result: 'trimmed', lines: 2, tracks: 0 })
  })
})

describe('keeping only the notes', () => {
  it('the recording, its parts and what came from it go, and the whole transcript; the notes and summary stay', async () => {
    const t = setup({ files: { 'them.ogg': 'x', 'me.m4a': 'x', 'me-clean.wav': 'x', 'voices.cache': 'x', 'original/me.m4a': 'x' } })
    t.store.updateMeeting(t.m.id, { transcriptionPending: true })
    expect(await keepOnlyNotes(t.m.id, t.d)).toEqual({ result: 'trimmed', lines: 5, tracks: 3 })
    expect(existsSync(t.dir)).toBe(false)
    expect(lines(t.store, t.m.id)).toEqual([])
    expect(t.store.notes(t.m.id)).toMatchObject({ mine: 'my notes', enhanced: 'the summary' })
    expect(t.store.meeting(t.m.id)?.transcriptionPending).toBeFalsy()
    expect(t.changed).toEqual([t.m.id])
  })
  it('never while it records', async () => {
    const t = setup({ state: 'recording' })
    expect(await keepOnlyNotes(t.m.id, t.d)).toEqual({ result: 'recording' })
    expect(lines(t.store, t.m.id)).toHaveLength(5)
  })
})
