import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openStore, type Store } from '../src/main/store'
import { createScrubber } from '../src/main/scrub'

const dirs: string[] = []
const stores: Store[] = []
afterEach(() => { for (const s of stores.splice(0)) s.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); vi.useRealTimers() })
const open = (file: string) => { const s = openStore(file); stores.push(s); return s }
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'yogurt-scrub-')); dirs.push(d); return d }
/** every byte Yogurt keeps for this database: the file and its log */
const bytes = (file: string) => Buffer.concat([readFileSync(file), ...(existsSync(`${file}-wal`) ? [readFileSync(`${file}-wal`)] : [])])
const SECRET = 'zanzibarquokka'

function meetingWithSecret(store: Store) {
  const m = store.createMeeting({ title: 'Private call', startedAt: 1, endedAt: 2, eventId: null, app: null, state: 'done', attendees: [] })
  store.addSegments(Array.from({ length: 40 }, (_, i) => ({ meetingId: m.id, track: 'them' as const, startMs: i * 1000, endMs: i * 1000 + 900, text: `line ${i} about ${SECRET} plans`, speaker: null })))
  store.setNotes(m.id, { mine: `my ${SECRET} notes`, enhanced: `summary of ${SECRET}` })
  return m
}

describe('deleting for good leaves nothing behind in the database files', () => {
  it('a deleted meeting\'s words are gone from the file, the log and the search index after a scrub', () => {
    const file = join(tmp(), 'yogurt.db')
    const store = open(file)
    store.firstScrub = false
    store.createMeeting({ title: 'Kept', startedAt: 3, endedAt: 4, eventId: null, app: null, state: 'done', attendees: [] })
    const m = meetingWithSecret(store)
    store.scrub()
    expect(bytes(file).includes(SECRET)).toBe(true)
    store.deleteMeeting(m.id)
    store.scrub()
    expect(bytes(file).includes(SECRET)).toBe(false)
    expect(existsSync(`${file}-wal`) ? statSync(`${file}-wal`).size : 0).toBe(0)
    expect(store.search(SECRET, 10)).toEqual([])
  })
  it('turns secure_delete on, and the search tables drop deleted words at once', () => {
    const store = open(join(tmp(), 'yogurt.db'))
    expect(Number((store.db.prepare('PRAGMA secure_delete').get() as { secure_delete: number }).secure_delete)).toBe(1)
    for (const t of ['segments_fts', 'notes_fts']) {
      expect(store.db.prepare(`SELECT v FROM ${t}_config WHERE k = 'secure-delete'`).get()).toMatchObject({ v: 1 })
    }
  })
  it('a database from before is rewritten once, then only when a quarter of it is free', () => {
    const file = join(tmp(), 'yogurt.db')
    const first = open(file)
    expect(first.firstScrub).toBe(true)
    expect(first.scrub()).toMatchObject({ vacuumed: true })
    expect(first.scrub()).toMatchObject({ vacuumed: false })
    first.close(); stores.splice(stores.indexOf(first), 1)
    expect(open(file).firstScrub).toBe(false)
  })
  it('an older database (user_version 2) with deleted text in its free pages is cleaned by the first scrub', () => {
    const file = join(tmp(), 'yogurt.db')
    const old = new DatabaseSync(file)
    old.exec(`PRAGMA secure_delete = OFF; CREATE TABLE t (x TEXT); INSERT INTO t VALUES ('${SECRET.repeat(400)}'); DELETE FROM t; PRAGMA wal_checkpoint(TRUNCATE); PRAGMA user_version = 2`)
    old.close()
    expect(readFileSync(file).includes(SECRET)).toBe(true)
    const store = open(file)
    expect(store.firstScrub).toBe(true)
    store.scrub()
    expect(bytes(file).includes(SECRET)).toBe(false)
  })
})

describe('the scrubber', () => {
  it('scrubs once for many deletes, a little later; vacuum when asked; again later when the log was busy', () => {
    vi.useFakeTimers()
    const calls: Array<{ vacuum?: boolean }> = []
    let busy = true
    const s = createScrubber({ scrub: (o) => { calls.push(o ?? {}); const r = { vacuumed: !!o?.vacuum, busy }; busy = false; return r } }, { delayMs: 10, retryMs: 100 })
    s.soon(); s.soon(); s.soon({ vacuum: true })
    vi.advanceTimersByTime(10)
    expect(calls).toEqual([{ vacuum: true }])
    vi.advanceTimersByTime(100)
    expect(calls).toEqual([{ vacuum: true }, { vacuum: false }])
    vi.advanceTimersByTime(1000)
    expect(calls).toHaveLength(2)
  })
  it('a failing scrub is logged, never thrown; one waiting runs at quit', () => {
    vi.useFakeTimers()
    const logs: string[] = []
    let n = 0
    const s = createScrubber({ scrub: () => { n++; if (n === 1) throw new Error('disk'); return { vacuumed: false, busy: false } } }, { delayMs: 10, log: (m) => logs.push(m) })
    s.soon(); vi.advanceTimersByTime(10)
    expect(logs).toEqual(['scrubbing the database after a delete failed'])
    s.soon(); s.flush()
    expect(n).toBe(2)
    s.flush(); expect(n).toBe(2)
  })
})
