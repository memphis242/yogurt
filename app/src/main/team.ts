// Yogurt and the team server (team/): meetings this person shares go up with their notes, summary and transcript and
// the folders they are filed in; what the others share comes down as meetings of its own, in the same folders. While
// a shared meeting records, its transcript is sent line by line for the server's live page.
//
// Who wins: a meeting belongs to the person who shared it, and their copy replaces everyone else's whenever it
// changes. A folder is the whole team's: the last change to its name, look or place stands. Deleting a folder is
// never sent. Nothing here reaches any server but the one in Settings → Team.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { asChanges, type LiveLine, type LivePost, type TeamChange, type TeamFolder, type TeamMeeting } from '../../../team/src/protocol'
import { AUDIO_SPEAKER } from '../shared/audioUpload'
import { DEFAULT_FOLDER_APPEARANCE, isFolderColor, isFolderIcon } from '../shared/folderAppearance'
import type { TeamLiveEvent, TeamLiveLine, TeamLiveSession, TeamMeetingState, TeamOptions, TeamProblem, TeamState } from '../shared/team'
import type { Segment, Store } from './store'

/** url: the server's origin. key: the access key, sealed by the keychain. autoSince: only meetings begun after
 * sharing-by-default was turned on are shared by it */
export type TeamSettings = { url: string; key: string; name?: string; auto?: boolean; autoSince?: number; live?: boolean }
type Row = { id: string; role: 'mine' | 'theirs'; hash: string; folders: string[]; owner: string | null; viewKey: string | null; gone: boolean }

const DEBOUNCE = 2000, PULL_EVERY = 15_000, RETRY = 30_000, RETRY_KEY = 300_000, LIVE_EVERY = 800, MAX_BYTES = 15_000_000
const hashOf = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
class Failed extends Error { readonly problem: TeamProblem; constructor(problem: TeamProblem) { super(problem); this.problem = problem } }

/** The server's address as typed, down to its origin; undefined for anything that isn't http or https */
export function teamOrigin(typed: string): string | undefined {
  const text = typed.trim()
  if (!text) return undefined
  try {
    const u = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `http://${text}`)
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname && !u.username && !u.password ? u.origin : undefined
  } catch { return undefined }
}

export function createTeam(d: {
  store: Store
  settings(): TeamSettings | undefined
  save(next: TeamSettings | undefined): void
  /** the keychain: both throw when there is none, and no key is ever kept in the clear */
  secrets: { seal(plain: string): string; open(sealed: string): string }
  /** recording, or its notes being written: it is sent once that is done */
  busy(id: string): boolean
  /** a copy whose owner took it back goes to the Trash */
  trash(id: string): void
  changed(what: 'state' | 'meetings' | 'folders', id?: string): void
  /** the title a local copy gets, from the original's */
  copyTitle?(title: string): string
  log?(line: string): void
  fetch?: typeof fetch; now?: () => number
}) {
  const { store } = d, now = d.now ?? Date.now, request = d.fetch ?? globalThis.fetch, log = d.log ?? (() => {})
  store.db.exec(`CREATE TABLE IF NOT EXISTS team_meetings (meeting_id TEXT PRIMARY KEY, role TEXT NOT NULL, hash TEXT NOT NULL DEFAULT '', folders TEXT NOT NULL DEFAULT '[]', owner TEXT, view_key TEXT, gone INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS team_folders (id TEXT PRIMARY KEY, hash TEXT NOT NULL, parent_id TEXT);
    CREATE TABLE IF NOT EXISTS team_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`)
  const meta = (key: string) => { const r = store.db.prepare('SELECT value FROM team_meta WHERE key = ?').get(key); return r ? String(r.value) : undefined }
  const setMeta = (key: string, value: string) => { store.db.prepare('INSERT INTO team_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value) }
  const toRow = (r: Record<string, unknown>): Row => ({ id: String(r.meeting_id), role: r.role === 'theirs' ? 'theirs' : 'mine', hash: String(r.hash),
    folders: JSON.parse(String(r.folders)) as string[], owner: r.owner == null ? null : String(r.owner), viewKey: r.view_key == null ? null : String(r.view_key), gone: !!r.gone })
  const rowOf = (id: string) => { const r = store.db.prepare('SELECT * FROM team_meetings WHERE meeting_id = ?').get(id); return r && toRow(r) }
  const rows = (where: string) => store.db.prepare(`SELECT * FROM team_meetings WHERE ${where}`).all().map(toRow)
  const setHash = (id: string, hash: string, folders: string[]) => { store.db.prepare('UPDATE team_meetings SET hash = ?, folders = ? WHERE meeting_id = ?').run(hash, JSON.stringify(folders), id) }
  const dropRow = (id: string) => { store.db.prepare('DELETE FROM team_meetings WHERE meeting_id = ?').run(id) }
  const teamFolder = (id: string) => store.db.prepare('SELECT hash, parent_id FROM team_folders WHERE id = ?').get(id)
  const keepFolder = (id: string, hash: string, parentId: string | null) => {
    store.db.prepare('INSERT INTO team_folders (id, hash, parent_id) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET hash = excluded.hash, parent_id = excluded.parent_id').run(id, hash, parentId)
  }

  let problem: TeamProblem | undefined, syncedAt: number | undefined
  let retryAt = 0, pulledAt = -Infinity, running: Promise<void> | undefined
  const head = () => Number(store.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM companion_changes').get()?.seq ?? 0)
  let localCursor = head(), startup = true
  /** my shared meetings with something to send, and when they last changed */
  const pending = new Map<string, number>()
  const pendingFolders = new Set<string>()

  const config = () => { const s = d.settings(); return s && teamOrigin(s.url) === s.url && s.key ? s : undefined }
  const setProblem = (next: TeamProblem | undefined) => { if (next !== problem) { problem = next; d.changed('state') } }
  const call = async (method: string, path: string, body?: unknown, key?: string, base?: string): Promise<Response> => {
    const s = config()
    const origin = base ?? s?.url
    if (!origin) throw new Failed('address')
    let secret = key
    if (secret === undefined) { try { secret = d.secrets.open(s!.key) } catch { throw new Failed('storage') } }
    const text = body === undefined ? undefined : JSON.stringify(body)
    let r: Response
    try {
      r = await request(origin + path, { method, redirect: 'error', signal: AbortSignal.timeout(30_000),
        headers: { Authorization: `Bearer ${secret}`, ...(text === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(text === undefined ? {} : { body: text }) })
    } catch { throw new Failed('network') }
    if (r.status === 401) throw new Failed('key')
    return r
  }

  // ── what goes up ──────────────────────────────────────────────────────────────────────────────────────────────
  const record = (id: string): TeamMeeting | undefined => {
    const m = store.meeting(id)
    if (!m || m.trashedAt != null) return undefined
    const n = store.notes(id)
    return { title: m.title, startedAt: m.startedAt, endedAt: m.endedAt, durationMs: m.durationMs ?? null, people: m.attendees.map((p) => p.name),
      folderIds: store.foldersOf(id).map((f) => f.id).sort(), notes: n.mine, summary: n.enhanced,
      transcript: store.segments(id).map((s) => ({ startMs: s.startMs, endMs: s.endMs, mine: s.track === 'me', text: s.text,
        // on the mic it is the person sharing; one microphone in a room names nobody
        speaker: s.track === 'me' || s.speaker === AUDIO_SPEAKER ? null : s.speaker })) }
  }
  const folderRecord = (id: string): TeamFolder | undefined => {
    const f = store.folder(id)
    return f && { name: f.name, parentId: f.parentId ?? null, icon: f.icon, color: f.color }
  }
  /** A folder and the folders it is inside, outermost first, each sent only if it changed since it was last in step */
  const pushFolder = async (id: string, seen = new Set<string>()): Promise<void> => {
    const r = folderRecord(id)
    if (!r || seen.has(id)) return
    seen.add(id)
    if (r.parentId) await pushFolder(r.parentId, seen)
    const hash = hashOf(r)
    if (teamFolder(id)?.hash === hash) return
    const answer = await call('PUT', `/v1/folders/${id}`, r)
    if (answer.status >= 500) throw new Failed('network')
    if (!answer.ok) { log(`team: the server refused folder ${id} (${answer.status})`); return }
    keepFolder(id, hash, r.parentId)
  }
  const pushMeeting = async (id: string): Promise<void> => {
    const row = rowOf(id)
    if (!row || row.role !== 'mine' || row.gone) return
    const r = record(id)
    if (!r) { store.db.prepare('UPDATE team_meetings SET gone = 1 WHERE meeting_id = ?').run(id); return }
    const hash = hashOf(r)
    if (hash === row.hash) return
    if (Buffer.byteLength(JSON.stringify(r)) > MAX_BYTES) { log(`team: meeting ${id} is too large to share`); setHash(id, hash, r.folderIds); return }
    for (const f of r.folderIds) await pushFolder(f)
    const answer = await call('PUT', `/v1/meetings/${id}`, r)
    // someone else's meeting under this id: it is not ours to share
    if (answer.status === 403) { log(`team: meeting ${id} belongs to someone else on the server`); dropRow(id); d.changed('meetings', id); return }
    if (answer.status >= 500) throw new Failed('network')
    // refused as it is: not sent again until it changes
    if (!answer.ok) { log(`team: the server refused meeting ${id} (${answer.status})`); setHash(id, hash, r.folderIds); return }
    setHash(id, hash, r.folderIds)
  }
  const takeBack = async (id: string): Promise<void> => {
    const answer = await call('DELETE', `/v1/meetings/${id}`)
    if (answer.ok || answer.status === 403 || answer.status === 404) { dropRow(id); return }
    throw new Failed('network')
  }

  // ── what comes down ───────────────────────────────────────────────────────────────────────────────────────────
  const applyFolder = (id: string, r: TeamFolder) => {
    const look = isFolderIcon(r.icon) && isFolderColor(r.color) ? { icon: r.icon, color: r.color } : DEFAULT_FOLDER_APPEARANCE
    const local = store.folder(id)
    const parent = r.parentId && store.folder(r.parentId) ? r.parentId : null
    if (!local) {
      store.createFolder(r.name, look, { id, at: now() }, parent ?? undefined)
      // meetings that came before their folder did
      for (const m of rows("role = 'theirs'")) if (m.folders.includes(id) && store.meeting(m.id)) store.addToFolder(id, m.id)
    } else {
      if (local.name !== r.name) store.renameFolder(id, r.name)
      if (local.icon !== look.icon || local.color !== look.color) store.setFolderAppearance(id, look)
      // its parent isn't here yet: it stays where it is until that folder comes (settle); a loop is refused by the store
      if ((local.parentId ?? null) !== r.parentId && (r.parentId === null || parent)) store.setFolderParent(id, parent)
    }
    keepFolder(id, '', r.parentId)
  }
  /** Folders whose parent has come since go inside it, and every shared folder is noted as it now stands here, so
   * only a change this person makes later is sent */
  const settle = () => {
    for (const f of store.db.prepare('SELECT id, hash, parent_id FROM team_folders').all()) {
      const id = String(f.id), want = f.parent_id == null ? null : String(f.parent_id), local = store.folder(id)
      if (!local) continue
      // a change this person just made to it is still on its way up: that one stands
      if (pendingFolders.has(id)) continue
      const moved = !!want && (local.parentId ?? null) !== want && !!store.folder(want) && store.setFolderParent(id, want)
      if (f.hash === '' || moved) keepFolder(id, hashOf(folderRecord(id)), want)
    }
  }
  const applyMeeting = (c: Extract<TeamChange, { kind: 'meeting' }>) => {
    const row = rowOf(c.id), local = store.meeting(c.id)
    if (c.deleted || !c.record) {
      if (row?.role !== 'theirs') return
      if (local?.source === 'team' && local.trashedAt == null) d.trash(c.id)
      dropRow(c.id)
      return
    }
    // my own, come back; or a meeting of this computer's that happens to share the id
    if (row?.role === 'mine' || (local && local.source !== 'team')) return
    const r = c.record, hash = hashOf(r)
    // the copy was deleted for good here: it stays away
    if (row && !local) { setHash(c.id, hash, r.folderIds); return }
    if (row && row.hash === hash) return
    const people = r.people.map((name) => ({ name, email: null }))
    if (!local) {
      store.createMeeting({ title: r.title, titleSource: 'user', source: 'team', sourceId: `team:${c.owner}`, startedAt: r.startedAt, endedAt: r.endedAt,
        durationMs: r.durationMs ?? undefined, eventId: null, app: null, attendees: people, state: 'done', keepAttendees: true }, c.id)
      store.db.prepare("INSERT INTO team_meetings (meeting_id, role, owner) VALUES (?, 'theirs', ?) ON CONFLICT(meeting_id) DO UPDATE SET role = 'theirs', owner = excluded.owner").run(c.id, c.owner)
    } else {
      store.updateMeeting(c.id, { title: r.title, startedAt: r.startedAt, endedAt: r.endedAt, ...(r.durationMs == null ? {} : { durationMs: r.durationMs }), attendees: people, sourceId: `team:${c.owner}` })
      store.db.prepare('UPDATE team_meetings SET owner = ? WHERE meeting_id = ?').run(c.owner, c.id)
      store.removeSegments(c.id)
    }
    store.setNotes(c.id, { mine: r.notes, enhanced: r.summary })
    if (r.transcript.length) store.addSegments(r.transcript.map((l): Omit<Segment, 'id'> => ({ meetingId: c.id, track: 'them', startMs: l.startMs, endMs: l.endMs, text: l.text, speaker: l.mine ? c.owner : l.speaker })))
    // filed as its owner files it, among the folders the team shares; folders of this person's own are left alone
    const here = new Set(store.foldersOf(c.id).map((f) => f.id))
    for (const f of here) if (!r.folderIds.includes(f) && teamFolder(f)) store.removeFromFolder(f, c.id)
    for (const f of r.folderIds) if (!here.has(f) && store.folder(f)) store.addToFolder(f, c.id)
    setHash(c.id, hash, r.folderIds)
    d.changed('meetings', c.id)
  }
  const pull = async (): Promise<void> => {
    for (let page = 0; page < 20; page++) {
      const cursor = Number(meta('cursor') ?? 0)
      const answer = await call('GET', `/v1/changes?since=${cursor}`)
      if (!answer.ok) throw new Failed('network')
      const got = asChanges(await answer.json().catch(() => undefined))
      if (!got) throw new Failed('network')
      // another database behind the same address: read it from the start, and send again what is shared
      if (meta('epoch') !== got.epoch) {
        setMeta('epoch', got.epoch)
        store.db.exec("UPDATE team_meetings SET hash = '' WHERE role = 'mine'; DELETE FROM team_folders")
        for (const r of rows("role = 'mine' AND gone = 0")) pending.set(r.id, -Infinity)
        if (cursor !== 0) { setMeta('cursor', '0'); continue }
      }
      let folders = false
      for (const c of got.changes) {
        try {
          if (c.kind === 'folder') { applyFolder(c.id, c.record); folders = true } else applyMeeting(c)
        } catch (e) { log(`team: could not take in ${c.kind} ${c.id}: ${e instanceof Error ? e.message : String(e)}`) }
      }
      settle()
      setMeta('cursor', String(got.cursor))
      if (folders || got.changes.length) d.changed('folders')
      if (!got.more) return
    }
  }

  // ── this computer's own changes ───────────────────────────────────────────────────────────────────────────────
  const readLocal = (s: TeamSettings) => {
    const top = head()
    if (top < localCursor) localCursor = top
    const changes = store.db.prepare('SELECT entity, entity_id FROM companion_changes WHERE seq > ? AND seq <= ?').all(localCursor, top)
    localCursor = top
    if (startup) {
      startup = false
      // whatever changed while Yogurt was closed
      for (const r of rows("role = 'mine' AND gone = 0")) pending.set(r.id, -Infinity)
      for (const f of store.db.prepare('SELECT id FROM team_folders').all()) pendingFolders.add(String(f.id))
    }
    let filed = false
    for (const c of changes) {
      const entity = String(c.entity), id = String(c.entity_id)
      if (entity === 'folder') { if (teamFolder(id)) pendingFolders.add(id); continue }
      if (entity === 'folderMembers') { filed = true; continue }
      if (entity === 'people') { for (const r of rows("role = 'mine' AND gone = 0")) pending.set(r.id, now()); continue }
      const row = rowOf(id)
      if (entity === 'notes' && (started.has(id) || endedLive.has(id)) && liveOn(id)) { queue(id).notes = true; schedule() }
      if (row?.role === 'mine' && !row.gone) { pending.set(id, now()); continue }
      if (row || entity !== 'meeting' || !s.auto) continue
      const m = store.meeting(id)
      if (m && m.source !== 'team' && m.source !== 'team-copy' && m.trashedAt == null && m.state !== 'prepared' && m.startedAt >= (s.autoSince ?? Infinity)) { markShared(id); pending.set(id, now()) }
    }
    if (filed) for (const r of rows("role = 'mine' AND gone = 0")) {
      if (JSON.stringify(store.foldersOf(r.id).map((f) => f.id).sort()) !== JSON.stringify(r.folders)) pending.set(r.id, now())
    }
  }
  const markShared = (id: string) => {
    store.db.prepare("INSERT INTO team_meetings (meeting_id, role, view_key) VALUES (?, 'mine', ?) ON CONFLICT(meeting_id) DO UPDATE SET gone = 0, hash = ''").run(id, randomBytes(32).toString('base64url'))
  }
  const work = async (s: TeamSettings, force: boolean): Promise<void> => {
    readLocal(s)
    if (!force && now() < retryAt) return
    try {
      for (const r of rows('gone = 1')) await takeBack(r.id)
      for (const id of [...pendingFolders]) { pendingFolders.delete(id); await pushFolder(id) }
      for (const [id, at] of [...pending]) {
        if (!force && now() - at < DEBOUNCE) continue
        // recording, or its notes still being written: once that is done
        if (d.busy(id)) continue
        await pushMeeting(id)
        pending.delete(id)
      }
      if (force || now() - pulledAt >= PULL_EVERY) { pulledAt = now(); await pull(); syncedAt = now(); d.changed('state') }
      retryAt = 0
      setProblem(undefined)
    } catch (e) {
      const why = e instanceof Failed ? e.problem : 'network'
      if (!(e instanceof Failed)) log(`team: ${e instanceof Error ? e.message : String(e)}`)
      retryAt = now() + (why === 'key' || why === 'storage' ? RETRY_KEY : RETRY)
      setProblem(why)
    }
  }
  /** One round: send what changed here, and every so often read what changed there. Rounds never overlap. */
  const tick = (force = false): Promise<void> => {
    const s = config()
    if (!s) return Promise.resolve()
    if (running) return force ? running.then(() => tick(true)) : running
    running = work(s, force).finally(() => { running = undefined })
    return running
  }

  // ── the transcript, live ──────────────────────────────────────────────────────────────────────────────────────
  type Queue = { lines: Map<string, LiveLine>; partial?: LivePost['partial']; ended?: true; whole: boolean; notes?: true }
  // endedLive: stopped, but the summary is still to come and goes to the same page
  const queues = new Map<string, Queue>(), started = new Set<string>(), endedLive = new Set<string>()
  let liveTimer: ReturnType<typeof setTimeout> | undefined, liveRetryAt = 0
  const liveOn = (id: string) => { const s = config(); if (!s?.live) return false; const r = rowOf(id); return !!r && r.role === 'mine' && !r.gone && !!r.viewKey }
  const lineOf = (s: Pick<Segment, 'track' | 'startMs' | 'text' | 'speaker'>): LiveLine => ({ key: `${s.track}:${s.startMs}`, startMs: s.startMs, mine: s.track === 'me', text: s.text,
    speaker: s.track === 'me' || s.speaker === AUDIO_SPEAKER ? null : s.speaker })
  const queue = (id: string) => { let q = queues.get(id); if (!q) { q = { lines: new Map(), whole: !started.has(id) && !endedLive.has(id) }; queues.set(id, q) } return q }
  const schedule = () => { if (!liveTimer) { liveTimer = setTimeout(() => { liveTimer = undefined; void flush() }, LIVE_EVERY); liveTimer.unref?.() } }
  const flush = async () => {
    if (now() < liveRetryAt) { if (queues.size) schedule(); return }
    for (const [id, q] of [...queues]) {
      queues.delete(id)
      const row = rowOf(id), m = store.meeting(id)
      if (!row?.viewKey || !m || !config()) continue
      // the first lines, or the first after the server was out of reach: everything said so far
      const lines = q.whole ? store.segments(id).map(lineOf) : [...q.lines.values()]
      const n = q.whole || q.notes ? store.notes(id) : undefined
      try {
        for (let i = 0; i === 0 || i < lines.length; i += 1000) {
          const last = i + 1000 >= lines.length
          const answer = await call('POST', `/v1/live/${id}`, { title: m.title, viewKey: row.viewKey, lines: lines.slice(i, i + 1000),
            ...(last && q.partial !== undefined ? { partial: q.partial } : {}), ...(last && q.ended ? { ended: true } : {}),
            ...(last && n ? { notes: n.mine, summary: n.enhanced } : {}) } satisfies LivePost)
          if (!answer.ok) throw new Failed('network')
        }
        if (q.ended) { started.delete(id); endedLive.add(id) } else if (q.lines.size || q.whole || q.partial !== undefined) { started.add(id); endedLive.delete(id) }
      } catch {
        // nothing is kept in line: when the server answers again it gets the transcript whole
        liveRetryAt = now() + 5000
        const again = queue(id)
        // after the stop only the notes are still being sent: the lines are there already
        again.whole = !endedLive.has(id) || !!q.ended || q.whole
        if (q.ended) again.ended = true
        if (q.notes) again.notes = true
      }
    }
    if (queues.size) schedule()
  }

  // ── someone else's transcript, watched in this window ─────────────────────────────────────────────────────────
  type Watched = { abort(): void; session?: TeamLiveSession; lines: Map<string, TeamLiveLine>; notes: string; summary: string | null }
  const watchers = new Map<string, Watched>()
  const bounded = (x: unknown, max: number): x is string => typeof x === 'string' && x.length <= max
  // the server is trusted no more than an app is: what doesn't look right is left out
  const asLine = (x: unknown): TeamLiveLine | undefined => {
    const l = x as Record<string, unknown> | null
    return l && typeof l === 'object' && bounded(l.key, 80) && typeof l.startMs === 'number' && Number.isFinite(l.startMs) && typeof l.mine === 'boolean' && bounded(l.text, 20_000)
      && (l.speaker === null || bounded(l.speaker, 200)) ? { key: l.key, startMs: l.startMs, mine: l.mine, text: l.text, speaker: l.speaker as string | null } : undefined
  }
  const asLines = (x: unknown) => Array.isArray(x) ? x.slice(0, 100_000).map(asLine).filter((l): l is TeamLiveLine => !!l) : []
  const asPartial = (x: unknown) => { const p = x as { mine?: unknown; text?: unknown } | null; return p && typeof p.mine === 'boolean' && bounded(p.text, 20_000) ? { mine: p.mine, text: p.text } : null }
  const asSession = (id: string, x: Record<string, unknown>): TeamLiveSession | undefined => bounded(x.title, 500) && bounded(x.owner, 200) && typeof x.startedAt === 'number' && typeof x.ended === 'boolean'
    ? { id, title: x.title, owner: x.owner, startedAt: x.startedAt, ended: x.ended } : undefined
  const toEvent = (w: Watched, id: string, name: string, x: Record<string, unknown>): TeamLiveEvent | undefined => {
    const text = (v: unknown) => bounded(v, 2_000_000) ? v : ''
    switch (name) {
      case 'snapshot': {
        const session = asSession(id, x)
        if (!session) return undefined
        const lines = asLines(x.lines)
        w.session = session; w.lines = new Map(lines.map((l) => [l.key, l])); w.notes = text(x.notes); w.summary = bounded(x.summary, 2_000_000) ? x.summary : null
        return { kind: 'snapshot', session, lines, partial: asPartial(x.partial), notes: w.notes, summary: w.summary }
      }
      case 'lines': { const lines = asLines(x.lines); for (const l of lines) w.lines.set(l.key, l); return { kind: 'lines', lines } }
      case 'partial': return { kind: 'partial', partial: asPartial(x.partial) }
      case 'notes': w.notes = text(x.notes); w.summary = bounded(x.summary, 2_000_000) ? x.summary : null; return { kind: 'notes', notes: w.notes, summary: w.summary }
      case 'title': if (!bounded(x.title, 500)) return undefined; if (w.session) w.session.title = x.title; return { kind: 'title', title: x.title }
      case 'ended': if (w.session) w.session.ended = true; return { kind: 'ended' }
      case 'resumed': if (w.session) w.session.ended = false; return { kind: 'resumed' }
      default: return undefined
    }
  }
  /** Follow a transcript live until stopped: each change goes to `on`. A dropped connection is made again. */
  const watch = (id: string, on: (e: TeamLiveEvent) => void): (() => void) => {
    watchers.get(id)?.abort()
    const control = new AbortController()
    const w: Watched = { abort: () => control.abort(), lines: new Map(), notes: '', summary: null }
    watchers.set(id, w)
    const wait = (ms: number) => new Promise<void>((done) => { const timer = setTimeout(done, ms); control.signal.addEventListener('abort', () => { clearTimeout(timer); done() }, { once: true }) })
    void (async () => {
      while (!control.signal.aborted) {
        const s = config()
        let key: string
        try { if (!s) throw new Error('not connected'); key = d.secrets.open(s.key) } catch { on({ kind: 'denied' }); return }
        try {
          const r = await request(`${s.url}/v1/live/${id}/events`, { headers: { Authorization: `Bearer ${key}` }, redirect: 'error', signal: control.signal })
          if (r.status === 401) { on({ kind: 'denied' }); return }
          if (r.status === 404) { on({ kind: 'gone' }); return }
          if (!r.ok || !r.body) throw new Error(`status ${r.status}`)
          const reader = r.body.pipeThrough(new TextDecoderStream()).getReader()
          let buffer = ''
          for (;;) {
            const { value, done } = await reader.read()
            if (done) break
            buffer += value
            if (buffer.length > 20_000_000) throw new Error('too much at once')
            let cut: number
            while ((cut = buffer.indexOf('\n\n')) >= 0) {
              const block = buffer.slice(0, cut); buffer = buffer.slice(cut + 2)
              const name = /^event: (.*)$/m.exec(block)?.[1], data = /^data: (.*)$/m.exec(block)?.[1]
              if (!name || !data) continue
              let parsed: unknown
              try { parsed = JSON.parse(data) } catch { continue }
              const e = parsed && typeof parsed === 'object' ? toEvent(w, id, name, parsed as Record<string, unknown>) : undefined
              if (e) on(e)
            }
          }
        } catch { if (control.signal.aborted) return }
        on({ kind: 'closed' })
        await wait(3000)
      }
    })()
    return () => { control.abort(); if (watchers.get(id) === w) watchers.delete(id) }
  }
  /** What is live on the server now */
  const liveList = async (): Promise<TeamLiveSession[]> => {
    const r = await call('GET', '/v1/live')
    if (!r.ok) throw new Failed('network')
    const v = await r.json().catch(() => undefined) as { live?: unknown } | undefined
    if (!v || !Array.isArray(v.live)) throw new Failed('network')
    return v.live.slice(0, 500).flatMap((x: Record<string, unknown>) => {
      const s = x && typeof x === 'object' && typeof x.id === 'string' && /^[\w-]{1,64}$/.test(x.id) ? asSession(x.id, x) : undefined
      return s ? [s] : []
    })
  }
  /** A new meeting of this computer's own with what `from` holds, filed in `folders`. Kept as it is from then on. */
  const makeCopy = (from: { title: string; owner: string; startedAt: number; endedAt: number | null; durationMs?: number; attendees: Array<{ name: string; email: string | null }>
    notes: string; summary: string | null; lines: Array<Omit<Segment, 'id' | 'meetingId'>>; folders: string[] }): string => {
    const id = randomUUID()
    store.createMeeting({ title: d.copyTitle?.(from.title) ?? from.title, titleSource: 'user', source: 'team-copy', sourceId: `team-copy:${from.owner}`,
      startedAt: from.startedAt, endedAt: from.endedAt, ...(from.durationMs == null ? {} : { durationMs: from.durationMs }), eventId: null, app: null,
      attendees: from.attendees, state: 'done', keepAttendees: true }, id)
    store.setNotes(id, { mine: from.notes, enhanced: from.summary })
    if (from.lines.length) store.addSegments(from.lines.map((l) => ({ ...l, meetingId: id })))
    for (const f of from.folders) if (store.folder(f)) store.addToFolder(f, id)
    d.changed('meetings', id); d.changed('folders')
    return id
  }


  const state = (): TeamState => {
    const s = config()
    const count = (role: string) => Number(store.db.prepare('SELECT COUNT(*) AS n FROM team_meetings WHERE role = ? AND gone = 0').get(role)?.n ?? 0)
    return { connected: !!s, ...(s ? { url: s.url, name: s.name } : {}), auto: !!s?.auto, live: !!s?.live, ...(problem ? { problem } : {}),
      shared: count('mine'), received: count('theirs'), ...(syncedAt === undefined ? {} : { syncedAt }) }
  }

  return {
    state,
    tick,
    /** Check the address and key with the server, then keep them. The key is kept only by the keychain. */
    async connect(typedUrl: string, typedKey: string): Promise<TeamState> {
      const url = teamOrigin(typedUrl), key = typedKey.trim()
      if (!url) return { ...state(), problem: 'address' }
      if (!/^[\w-]{43}$/.test(key)) return { ...state(), problem: 'key' }
      let name: string | undefined, epoch: string | undefined
      try {
        const answer = await call('GET', '/v1/me', undefined, key, url)
        const me = answer.ok ? await answer.json().catch(() => undefined) as { name?: unknown; epoch?: unknown } | undefined : undefined
        if (!me || typeof me.name !== 'string') throw new Failed('network')
        name = me.name.slice(0, 100)
        if (typeof me.epoch === 'string' && me.epoch.length <= 80) epoch = me.epoch
      } catch (e) { return { ...state(), problem: e instanceof Failed ? e.problem : 'network' } }
      let sealed: string
      try { sealed = d.secrets.seal(key) } catch { return { ...state(), problem: 'storage' } }
      const before = d.settings()
      if (before?.url !== url) {
        // another server: it is read from the start and is sent what is shared
        store.db.exec("DELETE FROM team_meta; DELETE FROM team_folders; UPDATE team_meetings SET hash = '' WHERE role = 'mine'")
        if (epoch) setMeta('epoch', epoch)
      }
      d.save({ ...(before?.url === url ? before : {}), url, key: sealed, name })
      problem = undefined; retryAt = 0; pulledAt = -Infinity; startup = true
      d.changed('state')
      void tick(true)
      return state()
    },
    /** This computer stops talking to the server. What was shared stays there; copies of the others' meetings stay here. */
    disconnect(): TeamState {
      d.save(undefined)
      problem = undefined; queues.clear(); started.clear(); endedLive.clear(); pending.clear(); pendingFolders.clear()
      for (const w of watchers.values()) w.abort()
      watchers.clear()
      d.changed('state')
      return state()
    },
    setOptions(o: TeamOptions): TeamState {
      const s = config()
      if (!s) return state()
      d.save({ ...s, ...(o.auto === undefined ? {} : { auto: o.auto, autoSince: o.auto ? (s.auto ? s.autoSince : now()) : undefined }), ...(o.live === undefined ? {} : { live: o.live }) })
      d.changed('state')
      return state()
    },
    meeting(id: string): TeamMeetingState {
      const s = config(), r = rowOf(id)
      if (!s) return { connected: false, shared: false }
      if (r?.role === 'theirs') return { connected: true, shared: false, from: r.owner ?? '' }
      const m = store.meeting(id)
      if (m?.source === 'team-copy') return { connected: true, shared: false, copyOf: m.sourceId?.replace(/^team-copy:/, '') ?? '' }
      const shared = !!r && !r.gone
      return { connected: true, shared, ...(shared && s.live && r.viewKey ? { liveLink: `${s.url}/live/${id}#k=${r.viewKey}` } : {}) }
    },
    /** Share a meeting of this computer's with the team: sent now if it is finished, else when it is */
    share(id: string): TeamMeetingState {
      const m = store.meeting(id), r = rowOf(id)
      // a local copy of someone's meeting stays this computer's own
      if (config() && m && m.source !== 'team' && m.source !== 'team-copy' && m.trashedAt == null && r?.role !== 'theirs') {
        markShared(id); pending.set(id, -Infinity)
        // already recording: the server's page gets what was said so far
        if (m.state === 'recording' && liveOn(id)) { queue(id); schedule() }
        d.changed('meetings', id)
        void tick()
      }
      return this.meeting(id)
    },
    /** Take a meeting back: the server forgets it and the others' copies go to their Trash */
    unshare(id: string): TeamMeetingState {
      const r = rowOf(id)
      if (r?.role === 'mine') {
        endedLive.delete(id)
        // its live page is told now, while the server still knows the meeting as this person's
        if (started.has(id)) { queue(id).ended = true; void flush() }
        store.db.prepare('UPDATE team_meetings SET gone = 1 WHERE meeting_id = ?').run(id)
        pending.delete(id)
        d.changed('meetings', id)
        void tick(true)
      }
      return this.meeting(id)
    },
    /** A recording began: shared from its first word when new meetings are, and shown live when that is on */
    meetingStarted(id: string) {
      const s = config(), m = store.meeting(id), r = rowOf(id)
      if (!s || !m || m.source === 'team') return
      if (!r && s.auto) { markShared(id); pending.set(id, now()); d.changed('meetings', id) }
      if (liveOn(id)) { queue(id); schedule() }
    },
    /** A copy of someone's shared meeting that stays as it is now, in the same folders. Undefined: not someone's shared meeting */
    saveCopy(id: string): string | undefined {
      const m = store.meeting(id), r = rowOf(id)
      if (!m || r?.role !== 'theirs' || m.trashedAt != null) return undefined
      const n = store.notes(id)
      return makeCopy({ title: m.title, owner: r.owner ?? '', startedAt: m.startedAt, endedAt: m.endedAt, durationMs: m.durationMs, attendees: m.attendees,
        notes: n.mine, summary: n.enhanced, folders: store.foldersOf(id).map((f) => f.id),
        lines: store.segments(id).map((s) => ({ track: s.track, startMs: s.startMs, endMs: s.endMs, text: s.text, speaker: s.speaker })) })
    },
    /** A copy of a transcript being watched, as it stands now. Undefined: nothing watched under that id yet */
    saveLiveCopy(id: string): string | undefined {
      const w = watchers.get(id), s = w?.session
      if (!w || !s) return undefined
      const lines = [...w.lines.values()].sort((a, b) => a.startMs - b.startMs)
      const shared = rowOf(id)?.role === 'theirs' ? store.foldersOf(id).map((f) => f.id) : []
      return makeCopy({ title: s.title, owner: s.owner, startedAt: s.startedAt, endedAt: null, attendees: [], notes: w.notes, summary: w.summary, folders: shared,
        lines: lines.map((l, i) => ({ track: 'them' as const, startMs: l.startMs, endMs: lines[i + 1]?.startMs ?? l.startMs + 1000, text: l.text, speaker: l.mine ? s.owner : l.speaker })) })
    },
    watch,
    liveList,
    /** A line the recogniser finished */
    liveSegment(seg: Omit<Segment, 'id'>) { if (!seg.hidden && liveOn(seg.meetingId)) { const q = queue(seg.meetingId), l = lineOf(seg); q.lines.set(l.key, l); q.partial = null; schedule() } },
    /** The words being said right now */
    livePartial(part: { meetingId: string; track: 'me' | 'them'; text: string }) { if (liveOn(part.meetingId)) { queue(part.meetingId).partial = { mine: part.track === 'me', text: part.text }; schedule() } },
    /** Names were put to voices: the lines go again with them */
    liveRefresh(id: string) { if (liveOn(id) && started.has(id)) { queue(id).whole = true; schedule() } },
    /** The recording stopped */
    liveEnd(id: string) { if (started.has(id) || queues.has(id)) { queue(id).ended = true; schedule() } },
    /** for tests: send what is waiting for the live page now */
    flushLive: flush,
  }
}
