// The team server: who is in the team, the meetings and folders they share, and transcripts shown live.
// One process and one SQLite file; nothing is encrypted here beyond what the VPN it lives in does, so it belongs on a
// machine the team owns. Yogurt talks to /v1 with a member's key; /live is a page for watching a transcript.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { ID, KEY, asFolder, asLivePost, asMeeting, type LiveLine, type LiveSession, type TeamChange, type TeamChanges } from './protocol.ts'
import { livePage, livePageCsp } from './page.ts'

const MEETING_BYTES = 16_000_000, SMALL_BYTES = 1_000_000, LIVE_BYTES = 5_000_000
const LIVE_SESSIONS = 200, LIVE_LINES = 50_000, LIVE_WATCHERS = 200
/** how long a finished transcript can still be opened from its link, and how long a silent one is kept */
const LIVE_AFTER_END = 3_600_000, LIVE_SILENT = 6 * 3_600_000
const PAGE = 200, PAGE_BYTES = 8_000_000

const sha = (text: string) => createHash('sha256').update(text).digest()
type Member = { id: number; name: string }
type Live = { owner: Member; title: string; viewKey: Buffer; startedAt: number; touched: number; endedAt: number | null
  lines: Map<string, LiveLine>; partial: { mine: boolean; text: string } | null; notes: string; summary: string | null; watchers: Set<ServerResponse> }
class Refused extends Error { readonly status: number; constructor(status: number, message: string) { super(message); this.status = status } }

export function createTeamServer(o: { file: string; now?: () => number; log?: (line: string) => void }) {
  const now = o.now ?? Date.now, log = o.log ?? (() => {})
  const db = new DatabaseSync(o.file)
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS members (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, key_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS meetings (id TEXT PRIMARY KEY, owner INTEGER NOT NULL, owner_name TEXT NOT NULL, seq INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, record TEXT);
    CREATE TABLE IF NOT EXISTS folders (id TEXT PRIMARY KEY, owner_name TEXT NOT NULL, seq INTEGER NOT NULL, record TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS meetings_seq ON meetings(seq); CREATE INDEX IF NOT EXISTS folders_seq ON folders(seq);`)
  // the epoch names this database: an app that sees a new one sends what it shares again and reads from the start
  db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('epoch', ?)").run(randomUUID())
  db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('seq', '0')").run()
  const epoch = String(db.prepare("SELECT value FROM meta WHERE key = 'epoch'").get()?.value)
  const nextSeq = () => Number(db.prepare("UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'seq' RETURNING value").get()?.value)
  const live = new Map<string, Live>()

  const member = (req: IncomingMessage): Member | undefined => {
    const m = /^Bearer ([\w-]{43})$/.exec(req.headers.authorization ?? '')
    if (!m) return undefined
    const r = db.prepare('SELECT id, name FROM members WHERE key_hash = ?').get(sha(m[1]).toString('hex'))
    return r && { id: Number(r.id), name: String(r.name) }
  }
  const body = (req: IncomingMessage, max: number) => new Promise<unknown>((resolve, reject) => {
    const parts: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > max) { reject(new Refused(413, 'too large')); req.destroy(); return }
      parts.push(chunk)
    })
    req.on('error', () => reject(new Refused(400, 'bad request')))
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8'))) } catch { reject(new Refused(400, 'not JSON')) } })
  })
  const json = (res: ServerResponse, status: number, value: unknown) => {
    const text = JSON.stringify(value)
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
    res.end(text)
  }
  const event = (res: ServerResponse, name: string, value: unknown) => { res.write(`event: ${name}\ndata: ${JSON.stringify(value)}\n\n`) }
  const tell = (s: Live, name: string, value: unknown) => { for (const w of s.watchers) event(w, name, value) }
  const session = (id: string, s: Live): LiveSession => ({ id, title: s.title, owner: s.owner.name, startedAt: s.startedAt, ended: s.endedAt !== null })
  const sweep = () => {
    for (const [id, s] of live) {
      if (s.endedAt !== null ? now() - s.endedAt > LIVE_AFTER_END : now() - s.touched > LIVE_SILENT) {
        for (const w of s.watchers) w.end()
        live.delete(id)
      }
    }
  }

  const changes = (since: number): TeamChanges => {
    const rows = db.prepare(`SELECT seq, 'meeting' AS kind, id, owner_name, deleted, record FROM meetings WHERE seq > ?1
      UNION ALL SELECT seq, 'folder', id, owner_name, 0, record FROM folders WHERE seq > ?1 ORDER BY seq LIMIT ?2`).all(since, PAGE + 1)
    const out: TeamChange[] = []
    let cursor = since, bytes = 0
    for (const r of rows.slice(0, PAGE)) {
      const text = r.record == null ? '' : String(r.record)
      if (out.length && bytes + text.length > PAGE_BYTES) break
      const base = { seq: Number(r.seq), id: String(r.id), owner: String(r.owner_name) }
      if (r.kind === 'folder') out.push({ ...base, kind: 'folder', record: JSON.parse(text) })
      else out.push(r.deleted ? { ...base, kind: 'meeting', deleted: true } : { ...base, kind: 'meeting', record: JSON.parse(text) })
      bytes += text.length; cursor = base.seq
    }
    return { changes: out, cursor, more: rows.some((r) => Number(r.seq) > cursor), epoch }
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://team'), path = url.pathname, method = req.method ?? 'GET'
    if (method === 'GET' && path === '/healthz') return json(res, 200, { ok: true })
    // the page holds nothing private: what it shows comes from /v1, with the key the person gives it
    if (method === 'GET' && (path === '/' || path === '/live' || /^\/live\/[\w-]{1,64}$/.test(path))) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': livePageCsp, 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' })
      res.end(livePage)
      return
    }
    if (!path.startsWith('/v1/')) throw new Refused(404, 'not found')
    const watch = /^\/v1\/live\/([\w-]{1,64})\/events$/.exec(path)
    const me = member(req)
    if (watch && method === 'GET') {
      sweep()
      const s = live.get(watch[1])
      // a link's key opens that one transcript; a member's key opens any
      const key = String(req.headers['x-view-key'] ?? '')
      const allowed = !!me || (!!s && KEY.test(key) && timingSafeEqual(sha(key), s.viewKey))
      if (!allowed) throw new Refused(401, 'no access')
      if (!s) throw new Refused(404, 'not live')
      if (s.watchers.size >= LIVE_WATCHERS) throw new Refused(503, 'too many watching')
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', 'X-Content-Type-Options': 'nosniff' })
      event(res, 'snapshot', { ...session(watch[1], s), lines: [...s.lines.values()], partial: s.partial, notes: s.notes, summary: s.summary })
      s.watchers.add(res)
      const beat = setInterval(() => res.write(': still here\n\n'), 20_000)
      res.on('close', () => { clearInterval(beat); s.watchers.delete(res) })
      return
    }
    if (!me) throw new Refused(401, 'no access')
    if (method === 'GET' && path === '/v1/me') {
      return json(res, 200, { name: me.name, members: db.prepare('SELECT name FROM members ORDER BY name COLLATE NOCASE').all().map((r) => String(r.name)), epoch })
    }
    if (method === 'GET' && path === '/v1/changes') {
      const since = Number(url.searchParams.get('since') ?? 0)
      if (!Number.isInteger(since) || since < 0) throw new Refused(400, 'bad cursor')
      return json(res, 200, changes(since))
    }
    if (method === 'GET' && path === '/v1/live') { sweep(); return json(res, 200, { live: [...live].map(([id, s]) => session(id, s)).sort((a, b) => b.startedAt - a.startedAt) }) }
    const one = /^\/v1\/(meetings|folders|live)\/([\w-]{1,64})$/.exec(path)
    if (!one || !ID.test(one[2])) throw new Refused(404, 'not found')
    const [, kind, id] = one
    if (kind === 'folders' && method === 'PUT') {
      const record = asFolder(await body(req, SMALL_BYTES))
      if (!record || record.parentId === id) throw new Refused(400, 'bad folder')
      // the last change wins; a loop two people make between them is refused by each app when it files the folder
      const seq = nextSeq()
      db.prepare('INSERT INTO folders (id, owner_name, seq, record) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET owner_name = excluded.owner_name, seq = excluded.seq, record = excluded.record')
        .run(id, me.name, seq, JSON.stringify(record))
      return json(res, 200, { seq })
    }
    if (kind === 'meetings' && (method === 'PUT' || method === 'DELETE')) {
      const record = method === 'PUT' ? asMeeting(await body(req, MEETING_BYTES)) : undefined
      if (method === 'PUT' && !record) throw new Refused(400, 'bad meeting')
      const held = db.prepare('SELECT owner FROM meetings WHERE id = ?').get(id)
      // only the person who shared a meeting changes it or takes it back
      if (held && Number(held.owner) !== me.id) throw new Refused(403, 'not yours')
      if (!held && method === 'DELETE') return json(res, 200, { seq: 0 })
      const seq = nextSeq()
      db.prepare('INSERT INTO meetings (id, owner, owner_name, seq, deleted, record) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET owner_name = excluded.owner_name, seq = excluded.seq, deleted = excluded.deleted, record = excluded.record')
        .run(id, me.id, me.name, seq, record ? 0 : 1, record ? JSON.stringify(record) : null)
      return json(res, 200, { seq })
    }
    if (kind === 'live' && method === 'POST') {
      const post = asLivePost(await body(req, LIVE_BYTES))
      if (!post) throw new Refused(400, 'bad lines')
      sweep()
      let s = live.get(id)
      if (s && s.owner.id !== me.id) throw new Refused(403, 'not yours')
      if (!s) {
        if (live.size >= LIVE_SESSIONS) throw new Refused(503, 'too many live')
        s = { owner: me, title: post.title, viewKey: sha(post.viewKey), startedAt: now(), touched: now(), endedAt: null, lines: new Map(), partial: null, notes: '', summary: null, watchers: new Set() }
        live.set(id, s)
        log(`live: ${me.name} started ${id}`)
      }
      s.touched = now(); s.viewKey = sha(post.viewKey)
      if (post.title !== s.title) { s.title = post.title; tell(s, 'title', { title: s.title }) }
      // recording again after a stop: the same transcript goes on. Notes and a summary written after the stop don't count
      if (s.endedAt !== null && !post.ended && (post.lines?.length || post.partial)) { s.endedAt = null; tell(s, 'resumed', {}) }
      // the summary is written after the stop: a finished transcript stays open an hour from its last change
      if (s.endedAt !== null && (post.notes !== undefined || post.summary !== undefined)) s.endedAt = now()
      if ((post.notes !== undefined && post.notes !== s.notes) || (post.summary !== undefined && post.summary !== s.summary)) {
        if (post.notes !== undefined) s.notes = post.notes
        if (post.summary !== undefined) s.summary = post.summary
        tell(s, 'notes', { notes: s.notes, summary: s.summary })
      }
      if (post.lines) {
        const kept: LiveLine[] = []
        for (const l of post.lines) if (s.lines.has(l.key) || s.lines.size < LIVE_LINES) { s.lines.set(l.key, l); kept.push(l) }
        if (kept.length) tell(s, 'lines', { lines: kept })
      }
      if (post.partial !== undefined) { s.partial = post.partial; tell(s, 'partial', { partial: s.partial }) }
      if (post.ended && s.endedAt === null) { s.endedAt = now(); s.partial = null; tell(s, 'ended', {}); log(`live: ${me.name} ended ${id}`) }
      return json(res, 200, { watching: s.watchers.size })
    }
    throw new Refused(405, 'not allowed')
  }

  return {
    /** for http.createServer: every failure is an answer, never a crash */
    handle(req: IncomingMessage, res: ServerResponse) {
      route(req, res).catch((e: unknown) => {
        const status = e instanceof Refused ? e.status : 500
        if (status === 500) log(`error: ${req.method} ${req.url}: ${e instanceof Error ? e.message : String(e)}`)
        if (res.headersSent) { res.end(); return }
        json(res, status, { error: e instanceof Refused ? e.message : 'server error' })
      })
    },
    /** A new member and their key, shown once: only its hash is kept. Throws when the name is taken or blank. */
    addMember(name: string): string {
      const clean = name.trim()
      if (!clean || clean.length > 100) throw new Error('A member needs a name of at most 100 characters')
      if (db.prepare('SELECT 1 FROM members WHERE name = ? COLLATE NOCASE').get(clean)) throw new Error(`There is already a member named ${clean}`)
      const key = randomBytes(32).toString('base64url')
      db.prepare('INSERT INTO members (name, key_hash, created_at) VALUES (?, ?, ?)').run(clean, sha(key).toString('hex'), now())
      return key
    },
    /** Their key stops working. What they shared stays, with their name on it. False: no such member */
    removeMember(name: string): boolean {
      return Number(db.prepare('DELETE FROM members WHERE name = ? COLLATE NOCASE').run(name.trim()).changes) > 0
    },
    members: (): Array<{ name: string; createdAt: number }> => db.prepare('SELECT name, created_at FROM members ORDER BY name COLLATE NOCASE').all().map((r) => ({ name: String(r.name), createdAt: Number(r.created_at) })),
    close() { for (const s of live.values()) for (const w of s.watchers) w.end(); live.clear(); db.close() },
  }
}
