import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore, type Store } from '../src/main/store'
import { Library, libraryTables } from '../src/main/library/store'
import { mergeBackup } from '../src/main/backup'
import { resolvePeople } from '../src/main/people'
import { acrossMeetings, readingLines, statementsRun } from './fixtures/statements'
import { createHash } from 'node:crypto'

const dirs: string[] = []
const stores: Store[] = []
function fresh() {
  const d = mkdtempSync(join(tmpdir(), 'yogurt-library-'))
  dirs.push(d)
  const s = openStore(join(d, 'yogurt.db'))
  stores.push(s)
  return { s, lib: new Library(s.db) }
}
afterEach(() => {
  stores.splice(0).forEach((s) => s.close())
  dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }))
})
const meeting = (s: Store, title: string, state: 'done' | 'recording' = 'done') =>
  s.createMeeting({ title, startedAt: 1000, endedAt: 2000, eventId: null, app: null, attendees: [{ name: 'Tarun Shah', email: null }], state })
const chunk = (startMs: number, text: string) => ({ startMs, endMs: startMs + 5000, text, speakers: ['You'] })

describe('the library index', () => {
  it('knows when a finished meeting needs chunks: a new one, and one whose lines, title or people changed since', () => {
    const { s, lib } = fresh()
    const a = meeting(s, 'Pricing')
    const live = meeting(s, 'Live', 'recording')
    s.addSegments([{ meetingId: a.id, track: 'me', startMs: 0, endMs: 900, text: 'The price is 20 dollars', speaker: null }])
    const stale = lib.stale(a.id)!
    expect(stale.meetingId).toBe(a.id)
    // one still going is never due
    expect(lib.stale(live.id)).toBeUndefined()
    lib.setChunks(a.id, stale.signature, ['You', 'Tarun Shah'], [chunk(0, 'You: The price is 20 dollars')], stale.lines)
    expect(lib.stale(a.id)).toBeUndefined()
    s.addSegments([{ meetingId: a.id, track: 'them', startMs: 1000, endMs: 1900, text: 'Too much', speaker: 'Tarun Shah' }])
    expect(lib.stale(a.id)).toBeDefined()
    lib.setChunks(a.id, lib.stale(a.id)!.signature, [], [])
    expect(lib.stale(a.id)).toBeUndefined()
    s.updateMeeting(a.id, { title: 'Pricing call' })
    expect(lib.stale(a.id)).toBeDefined()
  })

  it('keeps vectors per chunk and per model; new chunks for a meeting drop its old ones', () => {
    const { s, lib } = fresh()
    const a = meeting(s, 'Pricing')
    lib.setChunks(a.id, 'sig', [], [chunk(0, 'one'), chunk(5000, 'two')])
    const todo = lib.unembedded(a.id, 'gemma@512')
    expect(todo.map((c) => c.text)).toEqual(['one', 'two'])
    expect(todo[0]).toMatchObject({ meetingId: a.id, title: 'Pricing' })
    lib.setVector(todo[0].id, 'gemma@512', new Float32Array([0.6, 0.8]))
    expect(lib.unembedded(a.id, 'gemma@512').map((c) => c.text)).toEqual(['two'])
    // another model's vectors don't count
    expect(lib.unembedded(a.id, 'other@256')).toHaveLength(2)
    expect(lib.vectors('gemma@512')).toEqual([{ id: todo[0].id, meetingId: a.id, kind: 'transcript', vector: new Float32Array([0.6, 0.8]) }])
    lib.setChunks(a.id, 'sig2', [], [chunk(0, 'three')])
    expect(lib.vectors('gemma@512')).toEqual([])
    expect(lib.chunks(lib.unembedded(a.id, 'gemma@512').map((c) => c.id)).map((c) => c.text)).toEqual(['three'])
  })

  it('finds chunks by the words in their lines, best match first, within the meetings asked for', () => {
    const { s, lib } = fresh()
    const a = meeting(s, 'Pricing'), b = meeting(s, 'Hiring')
    s.addSegments([
      { meetingId: a.id, track: 'me', startMs: 0, endMs: 900, text: 'Hello everyone', speaker: null },
      { meetingId: a.id, track: 'them', startMs: 6000, endMs: 6900, text: 'The pricing for fifty seats is fine', speaker: 'Tarun Shah' },
      { meetingId: b.id, track: 'me', startMs: 0, endMs: 900, text: 'We need pricing for the contractor', speaker: null },
    ])
    lib.setChunks(a.id, 'x', [], [chunk(0, 'You: Hello everyone'), chunk(5000, 'Tarun Shah: The pricing for fifty seats is fine')])
    lib.setChunks(b.id, 'y', [], [chunk(0, 'You: We need pricing for the contractor')])
    const hits = lib.wordHits(['pricing', 'seats'])
    expect(lib.chunks(hits).map((c) => c.text)).toEqual(['Tarun Shah: The pricing for fifty seats is fine', 'You: We need pricing for the contractor'])
    expect(lib.chunks(lib.wordHits(['pricing'], [b.id])).map((c) => c.meetingId)).toEqual([b.id])
    expect(lib.wordHits([])).toEqual([])
    // where in its chunk the best line is
    const at = new Map<number, number>()
    lib.wordHits(['seats'], undefined, 300, at)
    expect([...at.values()]).toEqual([6000])
  })

  it('counts unindexed and repeated lines toward the limit and cites the best line of each chunk', () => {
    const { s, lib } = fresh()
    const a = meeting(s, 'Review'), b = meeting(s, 'Planning')
    s.addSegments(['budget', 'budget approved', 'budget approved yesterday', 'budget approved earlier this week'].map((text, i) =>
      ({ meetingId: i ? a.id : b.id, track: 'me', startMs: i * 1000, endMs: i * 1000 + 900, text, speaker: null })))
    lib.setChunks(a.id, 'x', [], [chunk(0, 'first'), chunk(3000, 'second')])
    expect(lib.wordHits(['budget'], undefined, 1)).toEqual([])
    expect(lib.chunks(lib.wordHits(['budget'], undefined, 3)).map(c => c.text)).toEqual(['first'])
    const at = new Map<number, number>()
    const hits = lib.wordHits(['budget'], [a.id], 3, at)
    expect(lib.chunks(hits).map(c => [c.text, at.get(c.id)])).toEqual([['first', 1000], ['second', 3000]])
  })

  it('a deleted meeting takes its chunks with it', () => {
    const { s, lib } = fresh()
    const a = meeting(s, 'Pricing')
    lib.setChunks(a.id, 'x', ['Tarun Shah'], [chunk(0, 'one')])
    s.deleteMeeting(a.id)
    expect(lib.unembedded(a.id, 'm')).toEqual([])
    expect(lib.people()).toEqual([])
  })
})

/**
 * The check as it was before it went meeting by meeting: one statement over every finished meeting joined to every
 * shown line. The per-meeting check has to name the same meetings, whatever changed.
 */
const sweep = (s: Store): string[] => (s.db.prepare(`SELECT m.id AS id, m.title AS title, m.attendees AS attendees, count(s.id) AS n, coalesce(sum(length(s.text)), 0) AS len,
  coalesce(sum(s.start_ms), 0) AS st, coalesce(sum(length(coalesce(s.speaker, ''))), 0) AS sp, ls.signature AS have
  FROM meetings m LEFT JOIN segments s ON s.meeting_id = m.id AND s.hidden = 0 LEFT JOIN library_sources ls ON ls.meeting_id = m.id
  WHERE m.state IN ('done', 'stopped') AND m.trashed_at IS NULL GROUP BY m.id ORDER BY m.started_at DESC`).all() as Array<Record<string, unknown>>)
  .filter((r) => createHash('sha1').update(`${r.n}:${r.len}:${r.st}:${r.sp}:${r.title}:${JSON.stringify(resolvePeople(s.db, JSON.parse(String(r.attendees))))}`).digest('hex') !== r.have)
  .map((r) => String(r.id))
/** the signature that check expects of one meeting */
const sweepSignature = (s: Store, id: string): string => {
  const r = s.db.prepare(`SELECT m.title AS title, m.attendees AS attendees, count(s.id) AS n, coalesce(sum(length(s.text)), 0) AS len, coalesce(sum(s.start_ms), 0) AS st,
    coalesce(sum(length(coalesce(s.speaker, ''))), 0) AS sp FROM meetings m LEFT JOIN segments s ON s.meeting_id = m.id AND s.hidden = 0 WHERE m.id = ?`).get(id) as Record<string, unknown>
  return createHash('sha1').update(`${r.n}:${r.len}:${r.st}:${r.sp}:${r.title}:${JSON.stringify(resolvePeople(s.db, JSON.parse(String(r.attendees))))}`).digest('hex')
}
const line = (meetingId: string, startMs: number, text: string, speaker: string | null = null) => ({ meetingId, track: speaker ? 'them' as const : 'me' as const, startMs, endMs: startMs + 900, text, speaker })
/** a meeting's chunks made from it as it is now, as the indexer does */
const index = (lib: Library, id: string) => { const due = lib.stale(id); if (due) lib.setChunks(id, due.signature, [], [chunk(0, 'its words')], due.lines) }
/** three finished meetings with lines, all in step; a has someone with an address, and a second line said by the other side */
function three() {
  const { s, lib } = fresh()
  const [a, b, c] = ['Pricing', 'Hiring', 'Roadmap'].map((title, i) =>
    s.createMeeting({ title, startedAt: 1000 * (i + 1), endedAt: 2000 * (i + 1), eventId: null, app: null, attendees: [{ name: 'Tarun Shah', email: 'tarun@example.com' }], state: 'done' }))
  for (const m of [a, b, c]) s.addSegments([line(m.id, 0, 'The price is twenty dollars'), line(m.id, 1000, 'Too much for us', 'Bo Park')])
  for (const m of [a, b, c]) index(lib, m.id)
  const due = () => [a, b, c].map((m) => m.id).filter((id) => lib.stale(id))
  return { s, lib, a, b, c, due, lines: (id: string) => s.segments(id, { hidden: true }) }
}

describe('what makes a meeting due for chunks again, looked at one meeting at a time', () => {
  type Rig = ReturnType<typeof three>
  const changes: Array<[string, (r: Rig) => void, ((r: Rig) => void)?]> = [
    ['a line is added', (r) => r.s.addSegments([line(r.a.id, 2000, 'Then fifteen')])],
    ['a line is deleted', (r) => r.s.deleteSegments([r.lines(r.a.id)[1].id])],
    ['an echo line is hidden', (r) => r.s.hideSegments([r.lines(r.a.id)[0].id])],
    ['a hidden line is shown again', (r) => r.s.showSegments(r.a.id), (r) => r.s.hideSegments([r.lines(r.a.id)[0].id])],
    ['a line is reworded', (r) => { r.s.db.prepare('UPDATE segments SET text = ? WHERE id = ?').run('The price is thirty', r.lines(r.a.id)[0].id) }],
    ['a line gets its speaker', (r) => r.s.setSegmentSpeakers([{ id: r.lines(r.a.id)[1].id, speaker: 'Bo Park-Lindqvist' }])],
    ['a line loses its speaker', (r) => r.s.setSegmentSpeakers([{ id: r.lines(r.a.id)[1].id, speaker: null }])],
    ['a line is retimed', (r) => { r.s.db.prepare('UPDATE segments SET start_ms = 500 WHERE id = ?').run(r.lines(r.a.id)[0].id) }],
    ['its title changes', (r) => r.s.updateMeeting(r.a.id, { title: 'Pricing call' })],
    ['someone is added to it', (r) => r.s.updateMeeting(r.a.id, { attendees: [...r.a.attendees, { name: 'Bo Park', email: null }] })],
    ['its transcript is read again and comes out the same length', (r) => {
      r.s.beginTranscriptionReplacement(r.a.id)
      r.s.addTranscriptionDraft(r.a.id, [line(r.a.id, 0, 'The cost is twenty dollars!'), line(r.a.id, 1000, 'Too much for me', 'Bo Park')])
      r.s.commitTranscriptionDraft(r.a.id)
    }],
    ['it finishes, after search read it while it was recorded', (r) => r.s.updateMeeting(r.a.id, { state: 'done' }), (r) => {
      r.s.updateMeeting(r.a.id, { state: 'recording' })
      r.lib.setChunks(r.a.id, 'live', [], [chunk(0, 'so far')])
    }],
    ['it comes back from the Trash with other lines than it left with', (r) => r.s.restoreMeeting(r.a.id), (r) => {
      r.s.trashMeeting(r.a.id, 5000)
      r.s.addSegments([line(r.a.id, 2000, 'Said before it was deleted, counted never')])
    }],
  ]
  it.each(changes)('%s: that meeting is due, the others are not', (_name, change, before) => {
    const r = three()
    before?.(r)
    if (before) index(r.lib, r.a.id)
    expect([sweep(r.s), r.due()]).toEqual([[], []])
    change(r)
    expect(sweep(r.s)).toEqual([r.a.id])
    expect(r.due()).toEqual([r.a.id])
    // chunked again, it is in step
    index(r.lib, r.a.id)
    expect([sweep(r.s), r.due()]).toEqual([[], []])
  })

  it('a person renamed everywhere makes every meeting they were in due', () => {
    const r = three()
    const other = meeting(r.s, 'Without them')
    index(r.lib, other.id)
    expect(r.s.renameAttendee(r.a.id, 0, 'Tarun S.')).toBe(true)
    expect(sweep(r.s).sort()).toEqual([r.a.id, r.b.id, r.c.id].sort())
    expect(r.due()).toEqual([r.a.id, r.b.id, r.c.id])
    expect(r.lib.stale(other.id)).toBeUndefined()
  })

  it('a meeting in the Trash or still going is never due, whatever changed in it', () => {
    const r = three()
    r.s.trashMeeting(r.a.id, 5000)
    r.s.updateMeeting(r.a.id, { title: 'Renamed in the Trash' })
    r.s.updateMeeting(r.b.id, { state: 'recording' })
    r.s.addSegments([line(r.b.id, 2000, 'Still talking')])
    expect([sweep(r.s), r.due()]).toEqual([[], []])
  })

  it('what does not change the chunks leaves a meeting in step', () => {
    const r = three()
    // how sure an echo was, a line hidden twice, the same speaker set again, another meeting's lines
    r.s.db.prepare('UPDATE segments SET echo_confident = 1 WHERE meeting_id = ?').run(r.a.id)
    r.s.setSegmentSpeakers([{ id: r.lines(r.a.id)[1].id, speaker: 'Bo Park' }])
    r.s.addSegments([line(r.b.id, 2000, 'Elsewhere')])
    expect(sweep(r.s)).toEqual([r.b.id])
    expect(r.due()).toEqual([r.b.id])
  })

  it('a meeting from a backup is checked against its own lines here, never taken on the backup\'s word', () => {
    const from = three(), into = fresh()
    // the backup is from when voices had letters: those lines come in without a speaker, so they are not what its chunks were made from
    from.s.db.exec('CREATE TABLE speakers (id INTEGER PRIMARY KEY)')
    from.lib.setEmbedded(from.a.id, 'gemma@512')
    mergeBackup(into.s.db, from.s.db)
    const ids = [from.a.id, from.b.id, from.c.id]
    expect(sweep(into.s).sort()).toEqual([...ids].sort())
    expect(ids.filter((id) => into.lib.stale(id))).toEqual(ids)
    // and its chunks are looked at before they count as read by the model
    expect(into.lib.page(10).map((m) => m.embedded)).toEqual([null, null, null])
  })

  it('a backup whose lines come in as they were keeps its chunks', () => {
    const from = three(), into = fresh()
    mergeBackup(into.s.db, from.s.db)
    expect(sweep(into.s)).toEqual([])
    expect([from.a.id, from.b.id, from.c.id].filter((id) => into.lib.stale(id))).toEqual([])
  })

  it('an older version of the app writing to the same library is noticed: lines it adds, chunks it makes', () => {
    const r = three()
    for (const c of r.lib.unembedded(r.a.id, 'gemma@512')) r.lib.setVector(c.id, 'gemma@512', new Float32Array([1, 0]))
    expect(r.lib.setEmbedded(r.a.id, 'gemma@512')).toBe(true)
    // as that version wrote them: knowing nothing of what was counted or read
    r.s.db.prepare("INSERT INTO segments (meeting_id, track, start_ms, end_ms, text) VALUES (?, 'me', 3000, 3900, 'One more thing')").run(r.a.id)
    expect(r.due()).toEqual([r.a.id])
    r.s.db.prepare('DELETE FROM library_chunks WHERE meeting_id = ?').run(r.a.id)
    r.s.db.prepare("INSERT INTO library_chunks (meeting_id, start_ms, end_ms, text, speakers) VALUES (?, 0, 5000, 'made by the older version', '[]')").run(r.a.id)
    r.s.db.prepare("INSERT INTO library_sources (meeting_id, signature, people) VALUES (?, ?, '[]') ON CONFLICT(meeting_id) DO UPDATE SET signature = excluded.signature, people = excluded.people").run(r.a.id, sweepSignature(r.s, r.a.id))
    expect([sweep(r.s), r.due()]).toEqual([[], []])
    expect(r.lib.page(10).find((m) => m.id === r.a.id)?.embedded).toBeNull()
    expect(r.lib.unembedded(r.a.id, 'gemma@512').map((c) => c.text)).toEqual(['made by the older version'])
  })
})

describe('reading no more of the library than a check needs', () => {
  // statements are watched from the moment a Library is made over the database (it keeps the ones it runs per meeting)
  const watched = (r: ReturnType<typeof three>) => { const ran = statementsRun(r.s.db); return { ran, lib: new Library(r.s.db) } }

  it('a meeting in step is checked without reading a line; its lines are counted again only once one of them changed', () => {
    const r = three(), { ran, lib } = watched(r)
    expect([r.a.id, r.b.id, r.c.id].filter((id) => lib.stale(id))).toEqual([])
    expect(ran.length).toBeGreaterThan(0)
    expect(readingLines(ran)).toEqual([])
    // another meeting's lines change: this one's are still not read
    r.s.addSegments([line(r.b.id, 2000, 'Elsewhere')])
    ran.length = 0
    expect(lib.stale(r.a.id)).toBeUndefined()
    expect(readingLines(ran)).toEqual([])
    // the changed one is counted, by its own id
    expect(lib.stale(r.b.id)).toBeDefined()
    expect(readingLines(ran)).toHaveLength(1)
    expect(acrossMeetings(ran)).toEqual([])
  })

  it('a title change is seen without reading the meeting\'s lines', () => {
    const r = three(), { ran, lib } = watched(r)
    r.s.updateMeeting(r.a.id, { title: 'Pricing call' })
    ran.length = 0
    expect(lib.stale(r.a.id)).toBeDefined()
    expect(ran.length).toBeGreaterThan(0)
    expect(readingLines(ran)).toEqual([])
  })

  it('a library from before lines were counted keeps its chunks: each meeting is counted once, then left alone', () => {
    const r = three(), { ran, lib } = watched(r)
    r.s.db.exec('UPDATE library_sources SET lines = NULL')
    expect(lib.uncounted(10).sort()).toEqual([r.a.id, r.b.id, r.c.id].sort())
    const ids = [r.a.id, r.b.id, r.c.id]
    expect(ids.filter((id) => lib.stale(id))).toEqual([])
    expect(readingLines(ran)).toHaveLength(3)
    expect(acrossMeetings(ran)).toEqual([])
    expect(lib.uncounted(10)).toEqual([])
    ran.length = 0
    expect(ids.filter((id) => lib.stale(id))).toEqual([])
    expect(readingLines(ran)).toEqual([])
  })

  it('lists the meetings whose lines changed since they were counted, and no others', () => {
    const r = three()
    expect(r.lib.uncounted(10)).toEqual([])
    r.s.addSegments([line(r.b.id, 2000, 'Elsewhere')])
    r.s.hideSegments([r.lines(r.c.id)[0].id])
    // one in the Trash waits until it is restored
    r.s.trashMeeting(r.c.id, 5000)
    expect(r.lib.uncounted(10)).toEqual([r.b.id])
    r.s.restoreMeeting(r.c.id)
    expect(r.lib.uncounted(10).sort()).toEqual([r.b.id, r.c.id].sort())
    expect(r.lib.uncounted(1)).toHaveLength(1)
  })

  it('goes through the library a page at a time, newest first, leaving the Trash out', () => {
    const { s, lib } = fresh()
    const made = Array.from({ length: 7 }, (_, i) => s.createMeeting({ title: `M${i}`, startedAt: i < 3 ? 5000 : 1000 * i, endedAt: null, eventId: null, app: null, attendees: [], state: i === 6 ? 'recording' : 'done' }))
    s.trashMeeting(made[4].id, 1)
    lib.setChunks(made[5].id, 'x', [], [chunk(0, 'one')])
    for (const c of lib.unembedded(made[5].id, 'gemma@512')) lib.setVector(c.id, 'gemma@512', new Float32Array([1, 0]))
    lib.setEmbedded(made[5].id, 'gemma@512')
    const seen: ReturnType<Library['page']> = []
    for (let page = lib.page(2); ; page = lib.page(2, seen[seen.length - 1])) { seen.push(...page); if (page.length < 2) break }
    // three share a start time: each still comes once
    expect(seen.map((m) => m.id)).toEqual([made[6], made[5], made[2], made[1], made[0], made[3]].map((m) => m.id))
    expect(seen.map((m) => m.finished)).toEqual([false, true, true, true, true, true])
    expect(seen.map((m) => [m.indexed, m.embedded])).toEqual([[false, null], [true, 'gemma@512'], [false, null], [false, null], [false, null], [false, null]])
  })
})

describe('conversations', () => {
  it('are kept newest first, with their turns and sources; renamed and deleted', () => {
    const { lib } = fresh()
    const a = lib.createConversation('First', 1000)
    const b = lib.createConversation('Second', 2000)
    expect(lib.conversations().map((c) => c.title)).toEqual(['Second', 'First'])
    const t = lib.addTurn(a, 'what about pricing?', 3000)
    lib.setTurn(t, 'It is 20 dollars [1].', false, [{ n: 1, meetingId: 'm1', title: 'Pricing', startedAt: 5, atMs: 6000 }])
    // asking moves a conversation to the top
    expect(lib.conversations().map((c) => c.id)).toEqual([a, b])
    expect(lib.turns(a)).toEqual([{ id: t, question: 'what about pricing?', answer: 'It is 20 dollars [1].', stopped: false, waitingModel: false, scope: [], sources: [{ n: 1, meetingId: 'm1', title: 'Pricing', startedAt: 5, atMs: 6000 }] }])
    lib.renameConversation(a, 'Pricing questions')
    expect(lib.conversation(a)?.title).toBe('Pricing questions')
    lib.deleteConversation(a)
    expect(lib.conversation(a)).toBeUndefined()
    expect(lib.turns(a)).toEqual([])
  })
})


it('adds download-wait persistence to an existing database without reclassifying old turns', () => {
  const { s, lib } = fresh()
  const id = lib.createConversation('Existing conversation')
  const answered = lib.addTurn(id, 'Answered question')
  lib.setTurn(answered, 'Saved answer', false, [])
  const interrupted = lib.addTurn(id, 'Interrupted question')
  s.db.exec('ALTER TABLE conversation_turns DROP COLUMN waiting_model')
  libraryTables(s.db)
  expect(lib.turns(id)).toMatchObject([
    { id: answered, answer: 'Saved answer', waitingModel: false },
    { id: interrupted, answer: '', waitingModel: false },
  ])
  expect(lib.waitingTurns()).toEqual([])
  const waiting = lib.addTurn(id, 'Waiting for the download', 3000, true)
  libraryTables(s.db)
  expect(lib.waitingTurns()).toEqual([{ conversationId: id, id: waiting, question: 'Waiting for the download' }])
})
