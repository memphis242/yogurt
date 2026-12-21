import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { createTeamServer } from '../../team/src/server.ts'
import { openStore, type Store } from '../src/main/store'
import { createTeam, teamOrigin, type TeamSettings } from '../src/main/team'
import { moveToTrash } from '../src/main/trash'

// One real team server and two or three Yogurts talking to it over HTTP, each with its own library.
let dir: string, server: ReturnType<typeof createTeamServer>, http: Server, base: string, clock: number, down = false
type Yogurt = { store: Store; team: ReturnType<typeof createTeam>; settings: { team?: TeamSettings }; busy: Set<string>; said: string[]; key: string; sync(): Promise<void> }
const all: Yogurt[] = []
const sealed = (plain: string) => `sealed:${Buffer.from(plain).toString('base64')}`
function yogurt(name: string, o: { keychain?: boolean } = {}): Yogurt {
  const store = openStore(join(dir, `${name}-${all.length}.db`))
  const y: Yogurt = { store, settings: {}, busy: new Set(), said: [], key: server.addMember(name), team: undefined as never,
    sync: async () => { clock += 20_000; await y.team.tick(true) } }
  y.team = createTeam({ store, now: () => clock, settings: () => y.settings.team, save: (next) => { y.settings.team = next },
    secrets: { seal: (p) => { if (o.keychain === false) throw new Error('no keychain'); return sealed(p) }, open: (s) => Buffer.from(s.slice(7), 'base64').toString() },
    busy: (id) => y.busy.has(id), trash: (id) => { moveToTrash(id, { store, moved: () => {} }) },
    changed: (what, id) => { y.said.push(id ? `${what}:${id}` : what) },
    fetch: (input, init) => down ? Promise.reject(new Error('down')) : fetch(input, init) })
  all.push(y)
  return y
}
const record = (y: Yogurt, title = 'Planning') => {
  const m = y.store.createMeeting({ title, startedAt: 1000, endedAt: 9000, eventId: null, app: 'Signal', attendees: [{ name: 'Grace', email: null }], state: 'done' })
  y.store.setNotes(m.id, { mine: 'my notes', enhanced: '## Decisions\n- ship it' })
  y.store.addSegments([{ meetingId: m.id, track: 'me', startMs: 0, endMs: 900, text: 'shall we ship', speaker: 'me' },
    { meetingId: m.id, track: 'them', startMs: 1000, endMs: 1900, text: 'yes', speaker: 'Grace' }, { meetingId: m.id, track: 'them', startMs: 2000, endMs: 2500, text: 'agreed', speaker: null }])
  return m.id
}
const connected = async (name: string) => { const y = yogurt(name); expect((await y.team.connect(base, y.key)).problem).toBeUndefined(); await y.team.tick(true); return y }
const lines = (y: Yogurt, id: string) => y.store.segments(id).map((s) => `${s.track}/${s.speaker}: ${s.text}`)
const tree = (y: Yogurt) => y.store.folders().map((f) => `${f.parentId ? y.store.folder(f.parentId)!.name + '/' : ''}${f.name}`).sort()

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'team-client-')); clock = 1_000_000; down = false; all.length = 0
  server = createTeamServer({ file: join(dir, 'team.db'), now: () => clock })
  http = createServer((req, res) => server.handle(req, res))
  await new Promise<void>((done) => http.listen(0, '127.0.0.1', done))
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`
})
afterEach(async () => {
  for (const y of all) y.store.close()
  http.closeAllConnections(); await new Promise((done) => http.close(done)); server.close(); rmSync(dir, { recursive: true, force: true })
})

describe('connecting to a team server', () => {
  it('the address is cut down to where the server is, and only web addresses count', () => {
    expect(teamOrigin(' 100.64.0.7:3200 ')).toBe('http://100.64.0.7:3200')
    expect(teamOrigin('https://team.mesh.example/some/page?x=1')).toBe('https://team.mesh.example')
    for (const bad of ['', '   ', 'file:///etc/passwd', 'ftp://host', 'http://user:pw@host', 'javascript:alert(1)']) expect(teamOrigin(bad)).toBeUndefined()
  })
  it('a good address and key connect, the key is kept sealed and never in the clear', async () => {
    const ada = yogurt('Ada')
    expect(await ada.team.connect(base + '/', ada.key)).toMatchObject({ connected: true, url: base, name: 'Ada' })
    expect(ada.settings.team!.key).toBe(sealed(ada.key))
    expect(JSON.stringify(ada.settings)).not.toContain(ada.key)
  })
  it('a wrong key, a wrong address, a server that is down and a computer with no keychain each say what is wrong, and nothing is kept', async () => {
    const ada = yogurt('Ada')
    expect(await ada.team.connect(base, 'x'.repeat(43))).toMatchObject({ connected: false, problem: 'key' })
    expect(await ada.team.connect(base, 'short')).toMatchObject({ connected: false, problem: 'key' })
    expect(await ada.team.connect('not a place:', ada.key)).toMatchObject({ connected: false, problem: 'address' })
    down = true
    expect(await ada.team.connect(base, ada.key)).toMatchObject({ connected: false, problem: 'network' })
    down = false
    const bare = yogurt('Bare', { keychain: false })
    expect(await bare.team.connect(base, bare.key)).toMatchObject({ connected: false, problem: 'storage' })
    expect(ada.settings.team).toBeUndefined(); expect(bare.settings.team).toBeUndefined()
  })
  it('nothing leaves a computer that isn’t connected, or a meeting nobody shared', async () => {
    const ada = yogurt('Ada'), bob = await connected('Bob')
    const id = record(ada)
    expect(ada.team.share(id)).toEqual({ connected: false, shared: false })
    await ada.team.tick(true)
    await ada.team.connect(base, ada.key); await ada.sync()
    await bob.sync()
    expect(bob.store.meeting(id)).toBeUndefined()
    expect(ada.team.state()).toMatchObject({ shared: 0, received: 0 })
  })
})

describe('sharing a meeting with the team', () => {
  it('its title, people, notes, summary and transcript arrive, with the sharer’s own lines under their name', async () => {
    const ada = await connected('Ada'), bob = await connected('Bob')
    const id = record(ada)
    expect(ada.team.share(id)).toMatchObject({ connected: true, shared: true })
    await ada.sync(); await bob.sync()
    const got = bob.store.meeting(id)!
    expect(got).toMatchObject({ title: 'Planning', startedAt: 1000, endedAt: 9000, state: 'done', source: 'team', sourceId: 'team:Ada', titleSource: 'user' })
    expect(got.attendees.map((p) => p.name)).toEqual(['Grace'])
    expect(bob.store.notes(id)).toMatchObject({ mine: 'my notes', enhanced: '## Decisions\n- ship it' })
    expect(lines(bob, id)).toEqual(['them/Ada: shall we ship', 'them/Grace: yes', 'them/null: agreed'])
    expect(bob.team.meeting(id)).toEqual({ connected: true, shared: false, from: 'Ada' })
    expect(bob.team.state()).toMatchObject({ received: 1, shared: 0 }); expect(ada.team.state()).toMatchObject({ shared: 1 })
    // it is found by search like any meeting of Bob's own
    expect(bob.store.search('ship', 10).map((h) => h.meetingId)).toContain(id)
    // and nothing comes back to Ada as a second copy
    await ada.sync()
    expect(ada.store.meetings({ limit: 10 })).toHaveLength(1)
    expect(lines(ada, id)[0]).toBe('me/me: shall we ship')
  })
  it('later changes follow: the summary rewritten, a line corrected, the title', async () => {
    const ada = await connected('Ada'), bob = await connected('Bob')
    const id = record(ada)
    ada.team.share(id); await ada.sync(); await bob.sync()
    ada.store.setNotes(id, { enhanced: '## Decisions\n- ship on Friday' })
    ada.store.updateMeeting(id, { title: 'Planning, week 12' })
    ada.store.removeSegments(id, { fromMs: 2000, toMs: 2500 })
    await ada.sync(); await bob.sync()
    expect(bob.store.meeting(id)!.title).toBe('Planning, week 12')
    expect(bob.store.notes(id).enhanced).toBe('## Decisions\n- ship on Friday')
    expect(lines(bob, id)).toEqual(['them/Ada: shall we ship', 'them/Grace: yes'])
    // nothing changed: nothing is sent or rewritten
    bob.said.length = 0
    await ada.sync(); await bob.sync()
    expect(bob.said.filter((s) => s.startsWith('meetings'))).toEqual([])
  })
  it('a meeting still recording, or whose notes are being written, goes once that is done', async () => {
    const ada = await connected('Ada'), bob = await connected('Bob')
    const id = record(ada)
    ada.busy.add(id); ada.team.share(id)
    await ada.sync(); await bob.sync()
    expect(bob.store.meeting(id)).toBeUndefined()
    ada.busy.delete(id)
    await ada.sync(); await bob.sync()
    expect(bob.store.meeting(id)).toBeDefined()
  })
  it('taken back, or moved to the Trash, it leaves the server and goes to the others’ Trash; restoring doesn’t share it again', async () => {
    const ada = await connected('Ada'), bob = await connected('Bob')
    const one = record(ada, 'One'), two = record(ada, 'Two')
    ada.team.share(one); ada.team.share(two); await ada.sync(); await bob.sync()
    expect(ada.team.unshare(one)).toMatchObject({ shared: false })
    ada.store.trashMeeting(two, clock)
    await ada.sync(); await ada.sync(); await bob.sync()
    expect(bob.store.meeting(one)!.trashedAt).toBeDefined(); expect(bob.store.meeting(two)!.trashedAt).toBeDefined()
    expect(bob.team.meeting(one)).toEqual({ connected: true, shared: false })
    ada.store.restoreMeeting(two); await ada.sync(); await ada.sync()
    expect(ada.team.meeting(two).shared).toBe(false)
    // a third person joining later never sees either
    const cy = await connected('Cy'); await cy.sync()
    expect(cy.store.meetings({ limit: 10 })).toEqual([])
    // Ada's own copies are untouched by taking them back
    expect(ada.store.meeting(one)!.trashedAt).toBeUndefined()
  })
  it('a copy is its owner’s: changes made to it here are not sent, and the owner’s next change replaces them', async () => {
    const ada = await connected('Ada'), bob = await connected('Bob'), cy = await connected('Cy')
    const id = record(ada)
    ada.team.share(id); await ada.sync(); await bob.sync()
    bob.store.setNotes(id, { enhanced: 'Bob rewrote this' }); bob.store.updateMeeting(id, { title: 'Bob’s title' })
    expect(bob.team.share(id)).toEqual({ connected: true, shared: false, from: 'Ada' })
    await bob.sync(); await cy.sync(); await ada.sync()
    expect(cy.store.meeting(id)!.title).toBe('Planning'); expect(ada.store.meeting(id)!.title).toBe('Planning')
    ada.store.setNotes(id, { mine: 'my notes, more' }); await ada.sync(); await bob.sync()
    expect(bob.store.meeting(id)!.title).toBe('Planning'); expect(bob.store.notes(id).enhanced).toBe('## Decisions\n- ship it')
  })
  it('a copy deleted for good here stays away, even when its owner changes it', async () => {
    const ada = await connected('Ada'), bob = await connected('Bob')
    const id = record(ada)
    ada.team.share(id); await ada.sync(); await bob.sync()
    bob.store.db.prepare('DELETE FROM meetings WHERE id = ?').run(id)
    ada.store.setNotes(id, { mine: 'changed' }); await ada.sync(); await bob.sync()
    expect(bob.store.meeting(id)).toBeUndefined()
  })
  it('with new meetings shared by default, only meetings begun after that was turned on go, and never a copy of someone else’s', async () => {
    const ada = await connected('Ada'), bob = await connected('Bob')
    const old = record(ada, 'Before')
    bob.team.setOptions({ auto: true })
    clock += 5000
    expect(ada.team.setOptions({ auto: true })).toMatchObject({ auto: true })
    await ada.sync()
    const fresh = ada.store.createMeeting({ title: 'After', startedAt: clock, endedAt: clock + 10, eventId: null, app: null, attendees: [], state: 'done' }).id
    ada.store.updateMeeting(old, { title: 'Before, renamed' })
    await ada.sync(); await ada.sync(); await bob.sync(); await bob.sync(); await ada.sync()
    expect(bob.store.meeting(fresh)).toBeDefined(); expect(bob.store.meeting(old)).toBeUndefined()
    expect(ada.team.meeting(fresh).shared).toBe(true)
    // Bob's copy of it, new on his computer, isn't shared back as his
    expect(bob.team.meeting(fresh)).toEqual({ connected: true, shared: false, from: 'Ada' })
    expect(ada.team.state()).toMatchObject({ shared: 1, received: 0 })
  })
  it('while the server is out of reach it says so, keeps what it has to send, and sends it when the server is back', async () => {
    const ada = await connected('Ada'), bob = await connected('Bob')
    const id = record(ada)
    down = true
    ada.team.share(id); await ada.sync()
    expect(ada.team.state().problem).toBe('network')
    down = false
    await ada.sync(); await bob.sync()
    expect(ada.team.state().problem).toBeUndefined()
    expect(bob.store.meeting(id)).toBeDefined()
  })
  it('a member removed from the team is told the key was refused, and sends nothing more', async () => {
    const ada = await connected('Ada'), bob = await connected('Bob')
    server.removeMember('Ada')
    const id = record(ada); ada.team.share(id); await ada.sync()
    expect(ada.team.state().problem).toBe('key')
    await bob.sync()
    expect(bob.store.meeting(id)).toBeUndefined()
  })
  it('a server started afresh behind the same address gets what is shared again', async () => {
    const ada = await connected('Ada'), bob = await connected('Bob')
    const id = record(ada); ada.team.share(id); await ada.sync(); await bob.sync()
    server.close(); rmSync(join(dir, 'team.db'), { force: true }); rmSync(join(dir, 'team.db-wal'), { force: true }); rmSync(join(dir, 'team.db-shm'), { force: true })
    server = createTeamServer({ file: join(dir, 'team.db'), now: () => clock })
    // the same people are let in again with new keys
    ada.key = server.addMember('Ada'); await ada.team.connect(base, ada.key)
    await ada.sync(); await ada.sync()
    const cy = await connected('Cy'); await cy.sync()
    expect(cy.store.meeting(id)?.title).toBe('Planning')
    void bob
  })
  it('disconnecting stops everything; copies stay here', async () => {
    const ada = await connected('Ada'), bob = await connected('Bob')
    const id = record(ada); ada.team.share(id); await ada.sync(); await bob.sync()
    expect(bob.team.disconnect()).toMatchObject({ connected: false })
    ada.store.setNotes(id, { mine: 'later' }); await ada.sync(); await bob.sync()
    expect(bob.store.notes(id).mine).toBe('my notes')
    expect(bob.settings.team).toBeUndefined()
  })
})

describe('folders the team shares', () => {
  it('a shared meeting brings the folders it is filed in, nested as they are; an unfiled one stays unfiled', async () => {
    const ada = await connected('Ada'), bob = await connected('Bob')
    const clients = ada.store.createFolder('Clients', { icon: 'folder', color: 'default' }), acme = ada.store.createFolder('Acme', { icon: 'folder', color: 'default' }, undefined, clients.id)
    ada.store.createFolder('Private', { icon: 'folder', color: 'default' })
    const filed = record(ada, 'Acme kickoff'), loose = record(ada, 'Loose')
    ada.store.addToFolder(acme.id, filed)
    ada.team.share(filed); ada.team.share(loose); await ada.sync(); await bob.sync()
    expect(tree(bob)).toEqual(['Clients', 'Clients/Acme'])
    expect(bob.store.foldersOf(filed).map((f) => f.id)).toEqual([acme.id])
    expect(bob.store.foldersOf(loose)).toEqual([])
    expect(bob.store.folderMeetingIds(clients.id)).toEqual([filed])
  })
  it('filing, moving and unfiling a shared meeting follows; a folder of the receiver’s own that holds the copy is left alone', async () => {
    const ada = await connected('Ada'), bob = await connected('Bob')
    const a = ada.store.createFolder('A', { icon: 'folder', color: 'default' }), b = ada.store.createFolder('B', { icon: 'folder', color: 'default' })
    const id = record(ada); ada.team.share(id); await ada.sync(); await bob.sync()
    const own = bob.store.createFolder('Bob’s own', { icon: 'folder', color: 'default' }); bob.store.addToFolder(own.id, id)
    ada.store.addToFolder(a.id, id); await ada.sync(); await bob.sync()
    expect(bob.store.foldersOf(id).map((f) => f.name).sort()).toEqual(['A', 'Bob’s own'])
    ada.store.removeFromFolder(a.id, id); ada.store.addToFolder(b.id, id); await ada.sync(); await bob.sync()
    expect(bob.store.foldersOf(id).map((f) => f.name).sort()).toEqual(['B', 'Bob’s own'])
    ada.store.removeFromFolder(b.id, id); await ada.sync(); await bob.sync()
    expect(bob.store.foldersOf(id).map((f) => f.name)).toEqual(['Bob’s own'])
    // Bob's own folder never went anywhere
    await bob.sync(); await ada.sync()
    expect(tree(ada)).toEqual(['A', 'B'])
  })
  it('a shared folder renamed or moved by anyone changes for everyone, and the last change stands', async () => {
    const ada = await connected('Ada'), bob = await connected('Bob')
    const top = ada.store.createFolder('Top', { icon: 'folder', color: 'default' }), kid = ada.store.createFolder('Kid', { icon: 'folder', color: 'default' }, undefined, top.id)
    const other = ada.store.createFolder('Other', { icon: 'folder', color: 'default' })
    const one = record(ada, 'One'), two = record(ada, 'Two')
    ada.store.addToFolder(kid.id, one); ada.store.addToFolder(other.id, two)
    ada.team.share(one); ada.team.share(two); await ada.sync(); await bob.sync()
    expect(tree(bob)).toEqual(['Other', 'Top', 'Top/Kid'])
    bob.store.renameFolder(kid.id, 'Child'); bob.store.setFolderParent(kid.id, other.id)
    await bob.sync(); await ada.sync()
    expect(tree(ada)).toEqual(['Other', 'Other/Child', 'Top'])
    ada.store.setFolderParent(kid.id, null); ada.store.renameFolder(kid.id, 'Grown')
    await ada.sync(); await bob.sync()
    expect(tree(bob)).toEqual(['Grown', 'Other', 'Top'])
    // in step: another round changes nothing on either side
    await ada.sync(); await bob.sync(); await ada.sync()
    expect(tree(ada)).toEqual(tree(bob))
  })
  it('two people nesting two folders inside each other can’t make a loop', async () => {
    const ada = await connected('Ada'), bob = await connected('Bob')
    const x = ada.store.createFolder('X', { icon: 'folder', color: 'default' }), y = ada.store.createFolder('Y', { icon: 'folder', color: 'default' })
    const one = record(ada, 'One'), two = record(ada, 'Two')
    ada.store.addToFolder(x.id, one); ada.store.addToFolder(y.id, two)
    ada.team.share(one); ada.team.share(two); await ada.sync(); await bob.sync()
    ada.store.setFolderParent(x.id, y.id); bob.store.setFolderParent(y.id, x.id)
    await ada.sync(); await bob.sync(); await ada.sync(); await bob.sync(); await ada.sync()
    for (const who of [ada, bob]) {
      const fx = who.store.folder(x.id)!, fy = who.store.folder(y.id)!
      expect(fx.parentId === y.id && fy.parentId === x.id).toBe(false)
      expect(who.store.folders()).toHaveLength(2)
    }
  })
  it('a folder that arrives before the folder it is inside goes in once that one comes', async () => {
    const ada = await connected('Ada'), bob = await connected('Bob')
    const kid = ada.store.createFolder('Kid', { icon: 'folder', color: 'default' })
    const id = record(ada); ada.store.addToFolder(kid.id, id)
    ada.team.share(id); await ada.sync(); await bob.sync()
    expect(tree(bob)).toEqual(['Kid'])
    // now it gets a parent that was never shared before: the parent goes up with it
    const top = ada.store.createFolder('Top', { icon: 'folder', color: 'default' })
    ada.store.setFolderParent(kid.id, top.id)
    await ada.sync(); await bob.sync()
    expect(tree(bob)).toEqual(['Top', 'Top/Kid'])
  })
})

/** what the server's live page would show for a link: its first event */
async function shown(link: string): Promise<{ status: number; data?: any }> {
  const m = /^(http:\/\/[^/]+)\/live\/([\w-]+)#k=([\w-]{43})$/.exec(link)!
  const r = await fetch(`${m[1]}/v1/live/${m[2]}/events`, { headers: { 'X-View-Key': m[3] } })
  if (!r.ok) return { status: r.status }
  const reader = r.body!.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  while (!buffer.includes('\n\n')) buffer += (await reader.read()).value ?? ''
  await reader.cancel()
  return { status: 200, data: JSON.parse(/^data: (.*)$/m.exec(buffer)![1]) }
}

describe('a transcript shown live', () => {
  const start = (y: Yogurt) => y.store.createMeeting({ title: 'Standup', startedAt: clock, endedAt: null, eventId: null, app: 'Signal', attendees: [], state: 'recording' }).id
  const say = (y: Yogurt, id: string, track: 'me' | 'them', startMs: number, text: string, speaker: string | null = null) => {
    const seg = { meetingId: id, track, startMs, endMs: startMs + 500, text, speaker: track === 'me' ? 'me' : speaker }
    y.store.addSegments([seg]); y.team.liveSegment(seg)
  }
  it('lines reach the server as they are said, for anyone with the meeting’s link, without their being a member', async () => {
    const ada = await connected('Ada')
    ada.team.setOptions({ live: true })
    const id = start(ada); ada.busy.add(id)
    ada.team.share(id)
    const link = ada.team.meeting(id).liveLink!
    expect(link).toMatch(new RegExp(`^${base}/live/${id}#k=[\\w-]{43}$`))
    say(ada, id, 'me', 0, 'good morning'); say(ada, id, 'them', 1000, 'morning', 'Grace')
    ada.team.livePartial({ meetingId: id, track: 'them', text: 'so the fir' })
    await ada.team.flushLive()
    expect((await shown(link)).data).toMatchObject({ title: 'Standup', owner: 'Ada', ended: false, partial: { mine: false, text: 'so the fir' },
      lines: [{ mine: true, speaker: null, text: 'good morning' }, { mine: false, speaker: 'Grace', text: 'morning' }] })
    // the meeting itself isn't sent while it records
    await ada.sync()
    const bob = await connected('Bob'); await bob.sync()
    expect(bob.store.meeting(id)).toBeUndefined()
    ada.team.liveEnd(id); await ada.team.flushLive()
    expect((await shown(link)).data).toMatchObject({ ended: true, partial: null })
  })
  it('nothing is sent live for a meeting that isn’t shared, or with live turned off', async () => {
    const ada = await connected('Ada'), bob = await connected('Bob')
    ada.team.setOptions({ live: true })
    const quiet = start(ada)
    say(ada, quiet, 'me', 0, 'private words'); ada.team.livePartial({ meetingId: quiet, track: 'me', text: 'priv' }); ada.team.liveEnd(quiet)
    await ada.team.flushLive()
    ada.team.setOptions({ live: false })
    const off = start(ada); ada.busy.add(off); ada.team.share(off)
    expect(ada.team.meeting(off).liveLink).toBeUndefined()
    say(ada, off, 'me', 0, 'also private'); await ada.team.flushLive()
    const live = await (await fetch(`${base}/v1/live`, { headers: { Authorization: `Bearer ${bob.key}` } })).json()
    expect(live).toEqual({ live: [] })
  })
  it('shared part-way through, or with the server out of reach for a while, the page still gets everything said so far', async () => {
    const ada = await connected('Ada')
    ada.team.setOptions({ live: true })
    const id = start(ada); ada.busy.add(id)
    say(ada, id, 'me', 0, 'before sharing')
    ada.team.share(id); await ada.team.flushLive()
    const link = ada.team.meeting(id).liveLink!
    expect((await shown(link)).data.lines.map((l: { text: string }) => l.text)).toEqual(['before sharing'])
    down = true
    say(ada, id, 'me', 1000, 'while down'); await ada.team.flushLive()
    down = false; clock += 6000
    say(ada, id, 'me', 2000, 'back'); await ada.team.flushLive()
    expect((await shown(link)).data.lines.map((l: { text: string }) => l.text)).toEqual(['before sharing', 'while down', 'back'])
  })
  it('when names are put to voices the lines go again with them, and when new meetings are shared by default a recording is live from its first word', async () => {
    const ada = await connected('Ada')
    ada.team.setOptions({ live: true, auto: true })
    const id = start(ada); ada.busy.add(id)
    ada.team.meetingStarted(id)
    say(ada, id, 'them', 0, 'hello')
    await ada.team.flushLive()
    const link = ada.team.meeting(id).liveLink!
    expect((await shown(link)).data.lines).toMatchObject([{ speaker: null, text: 'hello' }])
    ada.store.setSegmentSpeakers(ada.store.segments(id).map((s) => ({ id: s.id, speaker: 'Grace' })))
    ada.team.liveRefresh(id); await ada.team.flushLive()
    expect((await shown(link)).data.lines).toMatchObject([{ speaker: 'Grace', text: 'hello' }])
  })
  it('taking a meeting back while it records ends its live page, and its link opens nothing once the server forgets it', async () => {
    const ada = await connected('Ada')
    ada.team.setOptions({ live: true })
    const id = start(ada); ada.busy.add(id); ada.team.share(id)
    say(ada, id, 'me', 0, 'hello'); await ada.team.flushLive()
    const link = ada.team.meeting(id).liveLink!
    ada.team.unshare(id); await ada.team.flushLive()
    expect((await shown(link)).data.ended).toBe(true)
    say(ada, id, 'me', 1000, 'after taking it back'); await ada.team.flushLive()
    expect((await shown(link)).data.lines.map((l: { text: string }) => l.text)).toEqual(['hello'])
    clock += 3_700_000
    expect((await shown(link)).status).toBe(401)
  })
})

describe('watching a teammate’s meeting in Yogurt, and local copies', () => {
  const start = (y: Yogurt, title = 'Standup') => y.store.createMeeting({ title, startedAt: clock, endedAt: null, eventId: null, app: null, attendees: [], state: 'recording' }).id
  const say = (y: Yogurt, id: string, track: 'me' | 'them', startMs: number, text: string, speaker: string | null = null) => {
    const seg = { meetingId: id, track, startMs, endMs: startMs + 500, text, speaker: track === 'me' ? 'me' : speaker }
    y.store.addSegments([seg]); y.team.liveSegment(seg)
  }
  /** what a watcher has been told, until `until` says it has enough */
  const watching = (y: Yogurt, id: string) => {
    const seen: import('../src/shared/team').TeamLiveEvent[] = []
    const stop = y.team.watch(id, (e) => seen.push(e))
    return { seen, stop, until: async (ok: () => boolean) => { for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 10)); expect(ok()).toBe(true) } }
  }
  it('another member sees the lines, the owner’s notes as they type, the end, and the summary written after it', async () => {
    const ada = await connected('Ada'), bob = await connected('Bob')
    ada.team.setOptions({ live: true })
    const id = start(ada); ada.busy.add(id); ada.team.share(id)
    ada.store.setNotes(id, { mine: 'agenda' })
    say(ada, id, 'me', 0, 'morning')
    await ada.team.flushLive()
    expect((await bob.team.liveList()).map((s) => [s.id, s.owner, s.ended])).toEqual([[id, 'Ada', false]])
    const w = watching(bob, id)
    await w.until(() => w.seen.some((e) => e.kind === 'snapshot'))
    expect(w.seen[0]).toMatchObject({ kind: 'snapshot', session: { title: 'Standup', owner: 'Ada' }, notes: 'agenda', summary: null, lines: [{ mine: true, text: 'morning' }] })
    say(ada, id, 'them', 900, 'hello', 'Grace')
    ada.store.setNotes(id, { mine: 'agenda\n- ship' })
    await ada.team.tick(); await ada.team.flushLive()
    await w.until(() => w.seen.some((e) => e.kind === 'notes' && e.notes === 'agenda\n- ship'))
    expect(w.seen.some((e) => e.kind === 'lines' && e.lines[0].speaker === 'Grace')).toBe(true)
    ada.team.liveEnd(id); await ada.team.flushLive()
    await w.until(() => w.seen.some((e) => e.kind === 'ended'))
    // the summary comes after the stop, to the same viewer
    ada.store.setNotes(id, { enhanced: '## Decisions\n- ship' })
    await ada.team.tick(); await ada.team.flushLive()
    await w.until(() => w.seen.some((e) => e.kind === 'notes' && e.summary === '## Decisions\n- ship'))
    expect(w.seen.some((e) => e.kind === 'resumed')).toBe(false)
    // and what was watched can be kept as it is now
    const copy = bob.team.saveLiveCopy(id)!
    expect(bob.store.meeting(copy)).toMatchObject({ title: 'Standup', source: 'team-copy', state: 'done' })
    expect(bob.store.notes(copy)).toMatchObject({ mine: 'agenda\n- ship', enhanced: '## Decisions\n- ship' })
    expect(bob.store.segments(copy).map((s) => `${s.speaker}: ${s.text}`)).toEqual(['Ada: morning', 'Grace: hello'])
    w.stop()
  })
  it('a meeting that isn’t live, a removed key and a stopped watcher each end the watching', async () => {
    const ada = await connected('Ada'), bob = await connected('Bob')
    const gone = watching(bob, 'nothing')
    await gone.until(() => gone.seen.some((e) => e.kind === 'gone'))
    ada.team.setOptions({ live: true })
    const id = start(ada); ada.busy.add(id); ada.team.share(id); say(ada, id, 'me', 0, 'one'); await ada.team.flushLive()
    const w = watching(bob, id)
    await w.until(() => w.seen.length > 0)
    w.stop()
    say(ada, id, 'me', 1000, 'two'); await ada.team.flushLive()
    await new Promise((r) => setTimeout(r, 50))
    expect(w.seen.map((e) => e.kind)).toEqual(['snapshot'])
    server.removeMember('Bob')
    const denied = watching(bob, id)
    await denied.until(() => denied.seen.some((e) => e.kind === 'denied'))
  })
  it('a local copy of a shared meeting keeps what it held, in the same folders, while the shared one goes on changing', async () => {
    const ada = await connected('Ada'), bob = await connected('Bob')
    const folder = ada.store.createFolder('Clients', { icon: 'folder', color: 'default' })
    const id = record(ada); ada.store.addToFolder(folder.id, id)
    ada.team.share(id); await ada.sync(); await bob.sync()
    const copy = bob.team.saveCopy(id)!
    expect(copy).not.toBe(id)
    expect(bob.store.meeting(copy)).toMatchObject({ title: 'Planning', source: 'team-copy', sourceId: 'team-copy:Ada' })
    expect(bob.store.foldersOf(copy).map((f) => f.name)).toEqual(['Clients'])
    expect(lines(bob, copy)).toEqual(lines(bob, id))
    expect(bob.team.meeting(copy)).toEqual({ connected: true, shared: false, copyOf: 'Ada' })
    ada.store.setNotes(id, { enhanced: 'rewritten' }); ada.store.removeSegments(id)
    await ada.sync(); await bob.sync()
    expect(bob.store.notes(id).enhanced).toBe('rewritten')
    expect(bob.store.notes(copy).enhanced).toBe('## Decisions\n- ship it')
    expect(lines(bob, copy)).toHaveLength(3)
    // taken back: the shared one goes to the Trash, the copy stays
    ada.team.unshare(id); await ada.sync(); await bob.sync()
    expect(bob.store.meeting(id)!.trashedAt).toBeDefined(); expect(bob.store.meeting(copy)!.trashedAt).toBeUndefined()
  })
  it('a local copy is never shared, by hand or by default, and only someone else’s meeting can be copied', async () => {
    const ada = await connected('Ada'), bob = await connected('Bob'), cy = await connected('Cy')
    const id = record(ada); ada.team.share(id); await ada.sync(); await bob.sync()
    bob.team.setOptions({ auto: true }); clock -= 100_000_000
    const copy = bob.team.saveCopy(id)!
    clock += 200_000_000
    expect(bob.team.share(copy)).toEqual({ connected: true, shared: false, copyOf: 'Ada' })
    await bob.sync(); await bob.sync(); await cy.sync()
    expect(cy.store.meeting(copy)).toBeUndefined()
    expect(ada.team.saveCopy(id)).toBeUndefined()
    expect(bob.team.saveCopy('nothing')).toBeUndefined()
  })
})
