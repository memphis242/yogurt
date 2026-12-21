import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { createTeamServer } from '../../team/src/server.ts'
import { asChanges, type TeamMeeting } from '../../team/src/protocol.ts'

let dir: string, team: ReturnType<typeof createTeamServer>, http: Server, base: string, ada: string, bob: string, clock: number
const meeting = (over: Partial<TeamMeeting> = {}): TeamMeeting => ({ title: 'Planning', startedAt: 1000, endedAt: 2000, durationMs: 1000, people: ['Ada', 'Bob'],
  folderIds: [], notes: 'my notes', summary: '## Summary', transcript: [{ startMs: 0, endMs: 500, speaker: null, mine: true, text: 'hello' }], ...over })
const call = (key: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => fetch(base + path, { method,
  headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
  ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) })
const VIEW = 'v'.repeat(43)

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'team-')); clock = 10_000
  team = createTeamServer({ file: join(dir, 'team.db'), now: () => clock })
  ada = team.addMember('Ada'); bob = team.addMember('Bob')
  http = createServer((req, res) => team.handle(req, res))
  await new Promise<void>((done) => http.listen(0, '127.0.0.1', done))
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`
})
afterEach(async () => { http.closeAllConnections(); await new Promise((done) => http.close(done)); team.close(); rmSync(dir, { recursive: true, force: true }) })

describe('the team server: who gets in', () => {
  it('nothing under /v1 answers without a member’s key, and a made-up key is no key', async () => {
    for (const path of ['/v1/me', '/v1/changes', '/v1/live']) {
      expect((await call(null, 'GET', path)).status).toBe(401)
      expect((await call('x'.repeat(43), 'GET', path)).status).toBe(401)
    }
    expect((await call(null, 'PUT', '/v1/meetings/m1', meeting())).status).toBe(401)
    expect(await (await call(ada, 'GET', '/v1/me')).json()).toMatchObject({ name: 'Ada', members: ['Ada', 'Bob'] })
  })
  it('a removed member’s key stops working, what they shared stays, and nobody new inherits it', async () => {
    await call(bob, 'PUT', '/v1/meetings/m1', meeting())
    expect(team.removeMember('bob')).toBe(true)
    expect((await call(bob, 'GET', '/v1/me')).status).toBe(401)
    const eve = team.addMember('Eve')
    expect((await call(eve, 'PUT', '/v1/meetings/m1', meeting({ title: 'Mine now' }))).status).toBe(403)
    const got = asChanges(await (await call(ada, 'GET', '/v1/changes')).json())!
    expect(got.changes).toMatchObject([{ kind: 'meeting', id: 'm1', owner: 'Bob', record: { title: 'Planning' } }])
  })
  it('a name is taken once, whatever its capitals, and a blank one is refused', () => {
    expect(() => team.addMember('ADA')).toThrow(/already/)
    expect(() => team.addMember('  ')).toThrow(/name/)
    expect(team.members().map((m) => m.name)).toEqual(['Ada', 'Bob'])
  })
})

describe('the team server: shared meetings and folders', () => {
  it('a meeting comes back to every member whole, with who shared it; a change replaces it', async () => {
    expect((await call(ada, 'PUT', '/v1/meetings/m1', meeting())).status).toBe(200)
    const first = asChanges(await (await call(bob, 'GET', '/v1/changes?since=0')).json())!
    expect(first.changes).toEqual([{ seq: 1, kind: 'meeting', id: 'm1', owner: 'Ada', record: meeting() }])
    expect(first.more).toBe(false)
    await call(ada, 'PUT', '/v1/meetings/m1', meeting({ summary: 'better' }))
    const next = asChanges(await (await call(bob, 'GET', `/v1/changes?since=${first.cursor}`)).json())!
    expect(next.changes).toMatchObject([{ seq: 2, id: 'm1', record: { summary: 'better' } }])
    expect(asChanges(await (await call(bob, 'GET', `/v1/changes?since=${next.cursor}`)).json())!.changes).toEqual([])
  })
  it('only the person who shared a meeting changes it or takes it back; taken back, the others are told', async () => {
    await call(ada, 'PUT', '/v1/meetings/m1', meeting())
    expect((await call(bob, 'PUT', '/v1/meetings/m1', meeting({ title: 'x' }))).status).toBe(403)
    expect((await call(bob, 'DELETE', '/v1/meetings/m1')).status).toBe(403)
    expect((await call(ada, 'DELETE', '/v1/meetings/m1')).status).toBe(200)
    const got = asChanges(await (await call(bob, 'GET', '/v1/changes')).json())!
    expect(got.changes).toEqual([{ seq: 2, kind: 'meeting', id: 'm1', owner: 'Ada', deleted: true }])
    // nothing of it is kept
    expect(JSON.stringify(got)).not.toContain('my notes')
    // shared again later by the same person
    expect((await call(ada, 'PUT', '/v1/meetings/m1', meeting())).status).toBe(200)
    // taking back what was never shared is no error
    expect((await call(bob, 'DELETE', '/v1/meetings/never')).status).toBe(200)
  })
  it('a folder is anyone’s to change, the last change stands, and it can’t be put inside itself', async () => {
    await call(ada, 'PUT', '/v1/folders/f1', { name: 'Clients', parentId: null, icon: 'folder', color: 'default' })
    await call(bob, 'PUT', '/v1/folders/f2', { name: 'Acme', parentId: 'f1', icon: 'folder', color: 'blue' })
    await call(bob, 'PUT', '/v1/folders/f1', { name: 'Customers', parentId: null, icon: 'folder', color: 'default' })
    expect((await call(ada, 'PUT', '/v1/folders/f1', { name: 'Loop', parentId: 'f1', icon: 'folder', color: 'default' })).status).toBe(400)
    const got = asChanges(await (await call(ada, 'GET', '/v1/changes')).json())!
    expect(got.changes).toEqual([
      { seq: 2, kind: 'folder', id: 'f2', owner: 'Bob', record: { name: 'Acme', parentId: 'f1', icon: 'folder', color: 'blue' } },
      { seq: 3, kind: 'folder', id: 'f1', owner: 'Bob', record: { name: 'Customers', parentId: null, icon: 'folder', color: 'default' } }])
  })
  it('what isn’t a meeting or a folder is refused and nothing is stored: wrong shapes, odd ids, broken JSON', async () => {
    for (const bad of [{}, { ...meeting(), title: 5 }, { ...meeting(), transcript: [{ text: 'x' }] }, { ...meeting(), folderIds: ['../x'] }, { ...meeting(), startedAt: -1 }, 'not json{']) {
      expect((await call(ada, 'PUT', '/v1/meetings/m1', bad)).status).toBe(400)
    }
    expect((await call(ada, 'PUT', '/v1/folders/f1', { name: ' ', parentId: null, icon: 'folder', color: 'default' })).status).toBe(400)
    expect((await call(ada, 'PUT', '/v1/meetings/a%2Fb', meeting())).status).toBe(404)
    expect((await call(ada, 'GET', '/v1/changes?since=-3')).status).toBe(400)
    expect((await call(ada, 'GET', '/v1/nothing/x')).status).toBe(404)
    expect(asChanges(await (await call(ada, 'GET', '/v1/changes')).json())!.changes).toEqual([])
  })
  it('a body past the limit is refused', async () => {
    const r = await call(ada, 'PUT', '/v1/folders/f1', { name: 'x'.repeat(1_100_000), parentId: null, icon: 'folder', color: 'default' }).catch(() => undefined)
    // the server may cut the connection while the body is still being sent
    expect(r === undefined || r.status === 413).toBe(true)
    expect(asChanges(await (await call(ada, 'GET', '/v1/changes')).json())!.changes).toEqual([])
  })
  it('many changes come in pages, each read once, in order', async () => {
    for (let i = 0; i < 230; i++) await call(ada, 'PUT', `/v1/folders/f${i}`, { name: `F${i}`, parentId: null, icon: 'folder', color: 'default' })
    const one = asChanges(await (await call(bob, 'GET', '/v1/changes')).json())!
    expect(one.changes).toHaveLength(200); expect(one.more).toBe(true)
    const two = asChanges(await (await call(bob, 'GET', `/v1/changes?since=${one.cursor}`)).json())!
    expect(two.changes).toHaveLength(30); expect(two.more).toBe(false)
    expect([...one.changes, ...two.changes].map((c) => c.id)).toEqual(Array.from({ length: 230 }, (_, i) => `f${i}`))
  })
  it('the database on disk keeps everything across a restart, under the same name', async () => {
    await call(ada, 'PUT', '/v1/meetings/m1', meeting())
    const before = (await (await call(ada, 'GET', '/v1/me')).json()).epoch
    team.close()
    team = createTeamServer({ file: join(dir, 'team.db'), now: () => clock })
    const got = asChanges(await (await call(ada, 'GET', '/v1/changes')).json())!
    expect(got.epoch).toBe(before)
    expect(got.changes).toHaveLength(1)
  })
})

/** reads a stream of events until `until` events have come, then hangs up */
async function events(r: Response, until: number): Promise<Array<{ name: string; data: any }>> {
  const reader = r.body!.pipeThrough(new TextDecoderStream()).getReader(), out: Array<{ name: string; data: any }> = []
  let buffer = ''
  while (out.length < until) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += value
    let cut: number
    while ((cut = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, cut); buffer = buffer.slice(cut + 2)
      const name = /^event: (.*)$/m.exec(block)?.[1], data = /^data: (.*)$/m.exec(block)?.[1]
      if (name && data) out.push({ name, data: JSON.parse(data) })
    }
  }
  await reader.cancel()
  return out
}

describe('the team server: a transcript shown live', () => {
  const line = (key: string, text: string, startMs = 0) => ({ key, startMs, speaker: null, mine: true, text })
  it('someone who opens it late gets what was said so far, then each line as it comes, then that it ended', async () => {
    await call(ada, 'POST', '/v1/live/m1', { title: 'Standup', viewKey: VIEW, lines: [line('a', 'first')] })
    const stream = await call(bob, 'GET', '/v1/live/m1/events')
    expect(stream.status).toBe(200)
    const reading = events(stream, 4)
    await call(ada, 'POST', '/v1/live/m1', { title: 'Standup', viewKey: VIEW, partial: { mine: true, text: 'sec' } })
    // a line sent again under its key replaces itself (the recogniser corrected it)
    await call(ada, 'POST', '/v1/live/m1', { title: 'Standup', viewKey: VIEW, lines: [line('a', 'first, corrected'), line('b', 'second', 900)] })
    await call(ada, 'POST', '/v1/live/m1', { title: 'Standup', viewKey: VIEW, ended: true })
    const got = await reading
    expect(got.map((e) => e.name)).toEqual(['snapshot', 'partial', 'lines', 'ended'])
    expect(got[0]).toMatchObject({ name: 'snapshot', data: { title: 'Standup', owner: 'Ada', ended: false, lines: [{ key: 'a', text: 'first' }] } })
    expect(got.find((e) => e.name === 'lines')!.data.lines.map((l: { text: string }) => l.text)).toEqual(['first, corrected', 'second'])
    expect(got.some((e) => e.name === 'partial' && e.data.partial?.text === 'sec')).toBe(true)
    // opened after the end: the whole thing, marked ended, each line once
    const late = await events(await call(bob, 'GET', '/v1/live/m1/events'), 1)
    expect(late[0].data).toMatchObject({ ended: true, partial: null })
    expect(late[0].data.lines.map((l: { text: string }) => l.text)).toEqual(['first, corrected', 'second'])
  })
  it('the link’s key opens that one transcript without being a member; a wrong key, or the key of another, opens nothing', async () => {
    await call(ada, 'POST', '/v1/live/m1', { title: 'One', viewKey: VIEW, lines: [line('a', 'secret words')] })
    await call(bob, 'POST', '/v1/live/m2', { title: 'Two', viewKey: 'w'.repeat(43) })
    const ok = await call(null, 'GET', '/v1/live/m1/events', undefined, { 'X-View-Key': VIEW })
    expect(ok.status).toBe(200)
    expect((await events(ok, 1))[0].data.lines[0].text).toBe('secret words')
    expect((await call(null, 'GET', '/v1/live/m1/events', undefined, { 'X-View-Key': 'w'.repeat(43) })).status).toBe(401)
    expect((await call(null, 'GET', '/v1/live/m1/events')).status).toBe(401)
    // whether a transcript exists isn't told to someone without a key
    expect((await call(null, 'GET', '/v1/live/nothing/events', undefined, { 'X-View-Key': VIEW })).status).toBe(401)
    // and the list of what is live is for members
    expect((await call(null, 'GET', '/v1/live', undefined, { 'X-View-Key': VIEW })).status).toBe(401)
    expect((await (await call(bob, 'GET', '/v1/live')).json()).live.map((s: { id: string }) => s.id).sort()).toEqual(['m1', 'm2'])
  })
  it('only the person recording writes to their transcript', async () => {
    await call(ada, 'POST', '/v1/live/m1', { title: 'One', viewKey: VIEW })
    expect((await call(bob, 'POST', '/v1/live/m1', { title: 'Hijack', viewKey: VIEW, lines: [line('x', 'not said')] })).status).toBe(403)
    expect((await call(ada, 'POST', '/v1/live/m1', { title: 'One', viewKey: 'short' })).status).toBe(400)
  })
  it('an ended transcript can be opened for an hour and is then forgotten; a silent one after six', async () => {
    await call(ada, 'POST', '/v1/live/m1', { title: 'One', viewKey: VIEW, lines: [line('a', 'words')], ended: true })
    await call(ada, 'POST', '/v1/live/m2', { title: 'Two', viewKey: VIEW })
    clock += 3_600_000 + 1
    expect((await (await call(bob, 'GET', '/v1/live')).json()).live.map((s: { id: string }) => s.id)).toEqual(['m2'])
    expect((await call(bob, 'GET', '/v1/live/m1/events')).status).toBe(404)
    clock += 6 * 3_600_000
    expect((await (await call(bob, 'GET', '/v1/live')).json()).live).toEqual([])
  })
  it('the page is served to anyone, holds no meeting, and runs only its own script', async () => {
    for (const path of ['/', '/live', '/live/m1']) {
      const r = await call(null, 'GET', path)
      expect(r.status).toBe(200)
      expect(r.headers.get('content-security-policy')).toMatch(/^default-src 'none'; script-src 'sha256-[^']+'; style-src 'sha256-/)
    }
    await call(ada, 'POST', '/v1/live/m1', { title: 'A very private title', viewKey: VIEW })
    expect(await (await call(null, 'GET', '/live/m1')).text()).not.toContain('A very private title')
  })
})

describe('the team server: notes and summary on a live transcript', () => {
  it('they come with the snapshot and as they change, a summary written after the stop keeps it open and doesn’t restart it', async () => {
    await call(ada, 'POST', '/v1/live/m1', { title: 'One', viewKey: VIEW, notes: 'agenda', lines: [{ key: 'a', startMs: 0, speaker: null, mine: true, text: 'hi' }] })
    const reading = events(await call(bob, 'GET', '/v1/live/m1/events'), 4)
    await call(ada, 'POST', '/v1/live/m1', { title: 'One', viewKey: VIEW, ended: true })
    clock += 3_000_000
    await call(ada, 'POST', '/v1/live/m1', { title: 'One', viewKey: VIEW, notes: 'agenda', summary: '## Decisions' })
    await call(ada, 'POST', '/v1/live/m1', { title: 'One', viewKey: VIEW, notes: 'agenda', summary: '## Decisions' })
    await call(ada, 'POST', '/v1/live/m1', { title: 'One', viewKey: VIEW, notes: 'agenda, more', summary: '## Decisions' })
    const got = await reading
    expect(got[0].data).toMatchObject({ notes: 'agenda', summary: null })
    // the same notes sent again tell nobody anything
    expect(got.map((e) => e.name)).toEqual(['snapshot', 'ended', 'notes', 'notes'])
    expect(got[2].data).toEqual({ notes: 'agenda', summary: '## Decisions' })
    clock += 3_000_000
    const late = await events(await call(bob, 'GET', '/v1/live/m1/events'), 1)
    expect(late[0].data).toMatchObject({ ended: true, summary: '## Decisions', notes: 'agenda, more' })
  })
  it('notes that aren’t text are refused', async () => {
    expect((await call(ada, 'POST', '/v1/live/m1', { title: 'One', viewKey: VIEW, notes: 5 })).status).toBe(400)
    expect((await call(ada, 'POST', '/v1/live/m1', { title: 'One', viewKey: VIEW, summary: {} })).status).toBe(400)
  })
})
