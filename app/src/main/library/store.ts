import { SUBTREE } from '../folderTree'
import { attachContext, chipScope, contextKey, type ContextChip, type ContextTarget } from '../../shared/askContext'
import { peopleDirectory, resolvePeople } from '../people'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import type { Chunk, ChunkKind } from './chunks'
import type { AgentStep } from '../../shared/askAgent'
import type { LibrarySource } from '../../shared/types'

type Row = Record<string, unknown>

/**
 * The tables for chat across meetings, made with the rest in the Store constructor:
 * - library_sources: which version of each meeting its chunks were made from, and who was in it (for questions about a speaker);
 *   lines is what that version counted of the meeting's shown lines, kept while none of them changed (a trigger on the
 *   lines clears it), so checking a meeting reads no line until one did; embedded names the model that has read every
 *   chunk of it (new chunks clear it);
 * - library_chunks: the chunks, and each one's vector once the embedding model has read it (vector_model says which);
 *   kind says what a chunk is from: the transcript, the person's own notes or the summary (notes chunks have no time);
 * - conversations, conversation_turns: the saved chats. Not tied to a meeting, so backup.ts carries them on their own.
 */
export function libraryTables(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS library_sources (
      meeting_id TEXT PRIMARY KEY REFERENCES meetings(id) ON DELETE CASCADE, signature TEXT NOT NULL, people TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE IF NOT EXISTS library_chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT, meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
      start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL, text TEXT NOT NULL, speakers TEXT NOT NULL DEFAULT '[]', vector BLOB, vector_model TEXT);
    CREATE INDEX IF NOT EXISTS library_chunks_meeting ON library_chunks(meeting_id, start_ms);
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS conversation_turns (
      id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      question TEXT NOT NULL, answer TEXT NOT NULL DEFAULT '', stopped INTEGER NOT NULL DEFAULT 0, sources TEXT NOT NULL DEFAULT '[]', asked_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS conversation_turns_conversation ON conversation_turns(conversation_id, id);
  `)
  if (!(db.prepare('PRAGMA table_info(conversation_turns)').all() as Row[]).some(r => r.name === 'waiting_model')) db.exec('ALTER TABLE conversation_turns ADD COLUMN waiting_model INTEGER NOT NULL DEFAULT 0')
  if (!(db.prepare('PRAGMA table_info(conversation_turns)').all() as Row[]).some(r => r.name === 'scope')) db.exec('ALTER TABLE conversation_turns ADD COLUMN scope TEXT')
  if (!(db.prepare('PRAGMA table_info(conversation_turns)').all() as Row[]).some(r => r.name === 'steps')) db.exec('ALTER TABLE conversation_turns ADD COLUMN steps TEXT')
  if (!(db.prepare('PRAGMA table_info(conversation_turns)').all() as Row[]).some(r => r.name === 'ask_beta')) db.exec('ALTER TABLE conversation_turns ADD COLUMN ask_beta INTEGER')
  if (!(db.prepare('PRAGMA table_info(conversation_turns)').all() as Row[]).some(r => r.name === 'undo_rename')) db.exec('ALTER TABLE conversation_turns ADD COLUMN undo_rename TEXT')
  // An intervening edit ends Undo even if a later edit returns to the same words.
  db.exec(`
    CREATE INDEX IF NOT EXISTS conversation_renames ON conversation_turns(undo_rename) WHERE undo_rename IS NOT NULL;
    CREATE TRIGGER IF NOT EXISTS expire_rename AFTER UPDATE OF title, title_source ON meetings
    WHEN old.title IS NOT new.title OR old.title_source IS NOT new.title_source BEGIN
      UPDATE conversation_turns SET undo_rename = NULL WHERE undo_rename = new.id;
    END;
  `)
  const cols = (db.prepare('PRAGMA table_info(conversations)').all() as Row[]).map(r => r.name)
  for (const [name, definition] of Object.entries({ chips: "TEXT NOT NULL DEFAULT '[]'", draft: "TEXT NOT NULL DEFAULT ''", draft_chips: "TEXT NOT NULL DEFAULT '[]'", current_key: 'TEXT', legacy_meeting_id: 'TEXT', first_chips: 'TEXT' })) {
    if (!cols.includes(name)) db.exec(`ALTER TABLE conversations ADD COLUMN ${name} ${definition}`)
  }
  // Old global chats have no chips; the latest is the current global conversation.
  if (!cols.includes('current_key')) db.exec("UPDATE conversations SET current_key = '[]' WHERE id = (SELECT id FROM conversations ORDER BY updated_at DESC, rowid DESC LIMIT 1)")
  if (!(db.prepare('PRAGMA table_info(chat_turns)').all() as Row[]).some(r => r.name === 'unified')) db.exec('ALTER TABLE chat_turns ADD COLUMN unified INTEGER NOT NULL DEFAULT 0')
  const sources = (db.prepare('PRAGMA table_info(library_sources)').all() as Row[]).map(r => r.name)
  for (const name of ['lines', 'embedded', 'titled']) if (!sources.includes(name)) db.exec(`ALTER TABLE library_sources ADD COLUMN ${name} TEXT`)
  if (!(db.prepare('PRAGMA table_info(library_chunks)').all() as Row[]).some(r => r.name === 'kind')) db.exec("ALTER TABLE library_chunks ADD COLUMN kind TEXT NOT NULL DEFAULT 'transcript'")
  // Triggers, not the code that writes lines, notes and chunks, keep the two columns honest: every way of writing counts (a
  // backup coming in, an older version of the app on the same database). A row that arrives whole is checked before it
  // is trusted, so lines and embedded are only ever set by an update.
  // lines counted before the notes were part of what is counted (no notes triggers yet): counted again once, so a
  // meeting's notes and summary are chunked too (a meeting with neither counts to the same and keeps its chunks)
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'library_notes_au'").get()) db.exec('UPDATE library_sources SET lines = NULL')
  const uncount = (id: string) => `UPDATE library_sources SET lines = NULL WHERE meeting_id = ${id} AND lines IS NOT NULL;`
  db.exec(`
    CREATE INDEX IF NOT EXISTS library_sources_uncounted ON library_sources(meeting_id) WHERE lines IS NULL;
    CREATE TRIGGER IF NOT EXISTS library_lines_ai AFTER INSERT ON segments BEGIN ${uncount('new.meeting_id')} END;
    CREATE TRIGGER IF NOT EXISTS library_lines_ad AFTER DELETE ON segments BEGIN ${uncount('old.meeting_id')} END;
    CREATE TRIGGER IF NOT EXISTS library_lines_au AFTER UPDATE OF meeting_id, start_ms, text, speaker, hidden ON segments BEGIN
      ${uncount('old.meeting_id')} ${uncount('new.meeting_id')} END;
    CREATE TRIGGER IF NOT EXISTS library_notes_ai AFTER INSERT ON notes BEGIN ${uncount('new.meeting_id')} END;
    CREATE TRIGGER IF NOT EXISTS library_notes_ad AFTER DELETE ON notes BEGIN ${uncount('old.meeting_id')} END;
    CREATE TRIGGER IF NOT EXISTS library_notes_au AFTER UPDATE OF meeting_id, mine, enhanced ON notes BEGIN
      ${uncount('old.meeting_id')} ${uncount('new.meeting_id')} END;
    CREATE TRIGGER IF NOT EXISTS library_sources_ai AFTER INSERT ON library_sources BEGIN
      UPDATE library_sources SET lines = NULL, embedded = NULL WHERE meeting_id = new.meeting_id; END;
    CREATE TRIGGER IF NOT EXISTS library_chunks_ai AFTER INSERT ON library_chunks BEGIN
      UPDATE library_sources SET embedded = NULL WHERE meeting_id = new.meeting_id AND embedded IS NOT NULL; END;
  `)
  migrateMeetingChats(db)
}

/** Copy, never discard, legacy per-meeting turns. Safe to repeat after imports or reloads. */
export function migrateMeetingChats(db: DatabaseSync) {
  db.exec('SAVEPOINT meeting_chats')
  try {
    const meetings = db.prepare(`SELECT m.id, m.title, m.started_at AS first, coalesce(m.ended_at, m.started_at) AS last
      FROM chat_turns c JOIN meetings m ON m.id = c.meeting_id
      WHERE c.unified = 0 GROUP BY m.id`).all() as Row[]
    for (const m of meetings) {
      const chips: ContextChip[] = [{ kind: 'meeting', id: String(m.id) }]
      const key = contextKey(chips)
      const existing = db.prepare('SELECT id FROM conversations WHERE legacy_meeting_id = ?').get(String(m.id)) as Row | undefined
      const id = existing ? String(existing.id) : randomUUID()
      const current = db.prepare('SELECT 1 FROM conversations WHERE current_key = ?').get(key)
      if (!existing) db.prepare('INSERT INTO conversations (id,title,created_at,updated_at,chips,current_key,legacy_meeting_id) VALUES (?,?,?,?,?,?,?)')
        .run(id, String(m.title), Number(m.first), Number(m.last), JSON.stringify(chips), current ? null : key, String(m.id))
      db.prepare(`INSERT INTO conversation_turns (conversation_id, question, answer, stopped, asked_at)
        SELECT ?, question, answer, stopped, ? FROM chat_turns WHERE meeting_id = ? AND unified = 0 ORDER BY id`).run(id, Number(m.last), String(m.id))
      db.prepare('UPDATE conversations SET first_chips = coalesce(first_chips, chips) WHERE id = ?').run(id)
      db.prepare('UPDATE chat_turns SET unified = 1 WHERE meeting_id = ?').run(String(m.id))
    }
    db.exec('UPDATE conversations SET first_chips = chips WHERE first_chips IS NULL AND EXISTS (SELECT 1 FROM conversation_turns WHERE conversation_id = conversations.id)')
    db.exec('RELEASE meeting_chats')
  } catch (e) { db.exec('ROLLBACK TO meeting_chats; RELEASE meeting_chats'); throw e }
}

/** where a page of the library ended: the next one starts after it */
export type LibraryCursor = { startedAt: number; row: number }
export type LibraryChunk = { id: number; meetingId: string; startMs: number; endMs: number; text: string; speakers: string[]; kind: ChunkKind }
export type ConversationRow = { id: string; title: string; createdAt: number; updatedAt: number; chips: ContextChip[]; draft: string; draftChips: ContextChip[]; firstChips: ContextChip[] | null }
export type TurnRow = { id: number; question: string; answer: string; stopped: boolean; waitingModel: boolean; sources: LibrarySource[]; steps?: AgentStep[]; askBeta?: boolean; scope?: ContextTarget[] }

const kindOf = (k: unknown): ChunkKind => (k === 'mine' || k === 'summary' ? k : 'transcript')
const toChunk = (r: Row): LibraryChunk => ({ id: Number(r.id), meetingId: String(r.meeting_id), startMs: Number(r.start_ms), endMs: Number(r.end_ms), text: String(r.text), speakers: JSON.parse(String(r.speakers)), kind: kindOf(r.kind) })
const toConversation = (r: Row): ConversationRow => ({ id: String(r.id), title: String(r.title), createdAt: Number(r.created_at), updatedAt: Number(r.updated_at), chips: JSON.parse(String(r.chips)), draft: String(r.draft), draftChips: JSON.parse(String(r.draft_chips)), firstChips: r.first_chips == null ? null : JSON.parse(String(r.first_chips)) })
const asVector = (b: unknown) => { const u = b as Uint8Array; return new Float32Array(u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength)) }

/** Chunks, vectors and conversations over the Store's database (the tables come from libraryTables) */
export class Library {
  constructor(private db: DatabaseSync) {}
  /** the statements run once per meeting when many meetings are gone through (a pass, a search): prepared once */
  private prepared = new Map<string, StatementSync>()
  private each(sql: string): StatementSync {
    let s = this.prepared.get(sql)
    if (!s) this.prepared.set(sql, s = this.db.prepare(sql))
    return s
  }

  /**
   * What a meeting's chunks depend on among its shown lines: how many there are, how long their text and their
   * speakers' names are, and when they start; and a hash of its own notes and its summary ('' with neither). Reads that
   * meeting's lines and notes and no other's. Kept in library_sources.lines, which the triggers clear when a line or the
   * notes change, so a meeting in step is checked without reading either.
   */
  private countLines(meetingId: string): string {
    const r = this.each(`SELECT count(*) AS n, coalesce(sum(length(text)), 0) AS len, coalesce(sum(start_ms), 0) AS st,
      coalesce(sum(length(coalesce(speaker, ''))), 0) AS sp FROM segments WHERE meeting_id = ? AND hidden = 0`).get(meetingId) as Row
    const n = this.each('SELECT mine, enhanced FROM notes WHERE meeting_id = ?').get(meetingId) as Row | undefined
    const notes = !n || !String(n.mine).trim() && !String(n.enhanced ?? '').trim() ? ''
      : createHash('sha1').update(`${String(n.mine)}\u0000${String(n.enhanced ?? '')}`).digest('hex')
    return `${r.n}:${r.len}:${r.st}:${r.sp}${notes ? `:${notes}` : ''}`
  }

  /**
   * A finished meeting whose chunks are missing or were made from something else: its lines (shown ones), notes, title
   * or people changed since. The signature is a hash of all that. Nothing comes back for a meeting in step, one still
   * going, or one in the Trash. Only this meeting is read, and its lines and notes only when one changed since they were counted.
   */
  stale(meetingId: string): { meetingId: string; signature: string; lines: string } | undefined {
    const r = this.each(`SELECT m.title AS title, m.attendees AS attendees, ls.signature AS have, ls.lines AS lines
      FROM meetings m LEFT JOIN library_sources ls ON ls.meeting_id = m.id
      WHERE m.id = ? AND m.state IN ('done', 'stopped') AND m.trashed_at IS NULL`).get(meetingId) as Row | undefined
    if (!r) return undefined
    const rest = `${r.title}:${JSON.stringify(resolvePeople(this.db, JSON.parse(String(r.attendees))))}`
    const sign = (lines: string) => createHash('sha1').update(`${lines}:${rest}`).digest('hex')
    if (r.lines != null) {
      const signature = sign(String(r.lines))
      return signature === r.have ? undefined : { meetingId, signature, lines: String(r.lines) }
    }
    const lines = this.countLines(meetingId), signature = sign(lines)
    if (signature !== r.have) return { meetingId, signature, lines }
    // in step after all (counted for the first time, or a change that came to the same): not counted again until a line or the notes change
    this.each('UPDATE library_sources SET lines = ? WHERE meeting_id = ?').run(lines, meetingId)
    return undefined
  }

  /** the meeting is not finished yet (being recorded, or a note for one to come): search reads it as it is, without a signature */
  unfinished(meetingId: string): boolean {
    return !!this.each("SELECT 1 FROM meetings WHERE id = ? AND state NOT IN ('done', 'stopped')").get(meetingId)
  }

  /** finished meetings whose lines changed since they were counted, a few at a time: nothing is read of any other meeting */
  uncounted(limit: number): string[] {
    return (this.db.prepare(`SELECT ls.meeting_id AS id FROM library_sources ls JOIN meetings m ON m.id = ls.meeting_id
      WHERE ls.lines IS NULL AND m.state IN ('done', 'stopped') AND m.trashed_at IS NULL LIMIT ?`).all(limit) as Row[]).map((r) => String(r.id))
  }

  /**
   * Meetings not in the Trash, newest first, a page at a time (after: the last of the page before), for a pass over the
   * whole library that never holds the thread for long: a page reads no line and no chunk. finished: its chunks are
   * kept in step; indexed: it has chunks; embedded: the model that has read every one of them.
   */
  page(limit: number, after?: LibraryCursor): Array<LibraryCursor & { id: string; finished: boolean; indexed: boolean; embedded: string | null }> {
    const from = after ? 'AND m.started_at <= ? AND (m.started_at < ? OR m.rowid < ?)' : ''
    const rows = this.db.prepare(`SELECT m.id AS id, m.started_at AS at, m.rowid AS row, m.state IN ('done', 'stopped') AS finished,
      ls.meeting_id IS NOT NULL AS indexed, ls.embedded AS embedded FROM meetings m LEFT JOIN library_sources ls ON ls.meeting_id = m.id
      WHERE m.trashed_at IS NULL ${from} ORDER BY m.started_at DESC, m.rowid DESC LIMIT ?`)
      .all(...(after ? [after.startedAt, after.startedAt, after.row] : []), limit) as Row[]
    return rows.map((r) => ({ id: String(r.id), startedAt: Number(r.at), row: Number(r.row), finished: Number(r.finished) === 1, indexed: Number(r.indexed) === 1, embedded: r.embedded == null ? null : String(r.embedded) }))
  }

  /**
   * A meeting's chunks made again: an old one that is not among them goes (with its vector). lines: what stale() counted for this signature,
   * when the chunks are made from the lines as they are now; without it they are counted at the next check.
   */
  setChunks(meetingId: string, signature: string, people: string[], chunks: Chunk[], lines?: string) {
    const title = String((this.db.prepare('SELECT title FROM meetings WHERE id = ?').get(meetingId) as Row | undefined)?.title ?? '')
    this.db.exec('BEGIN')
    try {
      // A chunk whose words and kind are as before, in a meeting whose title is as before, keeps its row and its vector:
      // an edited paragraph of the notes is read again on its own, and the rest of the meeting is not written at all
      const had = this.db.prepare('SELECT titled FROM library_sources WHERE meeting_id = ?').get(meetingId) as Row | undefined
      const rows = had && had.titled === title
        ? this.db.prepare('SELECT id, kind, text, start_ms, end_ms, speakers FROM library_chunks WHERE meeting_id = ? ORDER BY id').all(meetingId) as Row[] : []
      if (!rows.length) this.db.prepare('DELETE FROM library_chunks WHERE meeting_id = ?').run(meetingId)
      const free = new Map<string, Row[]>()
      for (const r of rows) { const k = `${String(r.kind)}\u0000${String(r.text)}`; free.set(k, [...(free.get(k) ?? []), r]) }
      const ins = this.db.prepare('INSERT INTO library_chunks (meeting_id, start_ms, end_ms, text, speakers, kind) VALUES (?, ?, ?, ?, ?, ?)')
      const move = this.db.prepare('UPDATE library_chunks SET start_ms = ?, end_ms = ?, speakers = ? WHERE id = ?')
      for (const c of chunks) {
        const kind = c.kind ?? 'transcript', speakers = JSON.stringify(c.speakers)
        const same = free.get(`${kind}\u0000${c.text}`)?.shift()
        if (!same) { ins.run(meetingId, c.startMs, c.endMs, c.text, speakers, kind); continue }
        if (Number(same.start_ms) !== c.startMs || Number(same.end_ms) !== c.endMs || String(same.speakers) !== speakers) move.run(c.startMs, c.endMs, speakers, Number(same.id))
      }
      const drop = this.db.prepare('DELETE FROM library_chunks WHERE id = ?')
      for (const left of free.values()) for (const r of left) drop.run(Number(r.id))
      this.db.prepare('INSERT INTO library_sources (meeting_id, signature, people) VALUES (?, ?, ?) ON CONFLICT(meeting_id) DO UPDATE SET signature = excluded.signature, people = excluded.people')
        .run(meetingId, signature, JSON.stringify(people))
      this.db.prepare('UPDATE library_sources SET lines = ?, embedded = NULL, titled = ? WHERE meeting_id = ?').run(lines ?? null, title, meetingId)
      this.db.exec('COMMIT')
    } catch (e) { this.db.exec('ROLLBACK'); throw e }
  }
  /** finished meetings not in the Trash (total), and how many of them this model has read whole (done) */
  embeddedCounts(model: string): { done: number; total: number } {
    const r = this.each(`SELECT count(*) AS total, coalesce(sum(ls.embedded IS ?), 0) AS done FROM meetings m LEFT JOIN library_sources ls ON ls.meeting_id = m.id
      WHERE m.state IN ('done', 'stopped') AND m.trashed_at IS NULL`).get(model) as Row
    return { done: Number(r.done), total: Number(r.total) }
  }
  hasChunks(meetingId: string): boolean { return !!this.db.prepare('SELECT 1 FROM library_sources WHERE meeting_id = ?').get(meetingId) }

  /** a meeting's chunks this model has not read yet, in order; none of a meeting in the Trash */
  unembedded(meetingId: string, model: string): Array<LibraryChunk & { title: string }> {
    return (this.db.prepare(`SELECT c.id, c.meeting_id, c.start_ms, c.end_ms, c.text, c.speakers, c.kind, m.title AS title FROM library_chunks c JOIN meetings m ON m.id = c.meeting_id
      WHERE c.meeting_id = ? AND (c.vector IS NULL OR c.vector_model IS NOT ?) AND m.trashed_at IS NULL ORDER BY c.start_ms`).all(meetingId, model) as Row[])
      .map((r) => ({ ...toChunk(r), title: String(r.title) }))
  }
  /** This model has read every chunk of the meeting: it is not looked at again until its chunks are made again. false: some are still unread */
  setEmbedded(meetingId: string, model: string): boolean {
    return Number(this.db.prepare(`UPDATE library_sources SET embedded = ? WHERE meeting_id = ?
      AND NOT EXISTS (SELECT 1 FROM library_chunks WHERE meeting_id = ? AND (vector IS NULL OR vector_model IS NOT ?))`).run(model, meetingId, meetingId, model).changes) > 0
  }
  setVector(id: number, model: string, v: Float32Array) {
    this.db.prepare('UPDATE library_chunks SET vector = ?, vector_model = ? WHERE id = ?').run(new Uint8Array(v.buffer, v.byteOffset, v.byteLength), model, id)
  }
  /** every vector this model made (of the meetings given), none of a meeting in the Trash */
  vectors(model: string, meetingIds?: string[]): Array<{ id: number; meetingId: string; kind: ChunkKind; vector: Float32Array }> {
    const live = 'meeting_id NOT IN (SELECT id FROM meetings WHERE trashed_at IS NOT NULL)'
    const rows = meetingIds
      ? this.db.prepare(`SELECT id, meeting_id, kind, vector FROM library_chunks WHERE vector_model = ? AND ${live} AND meeting_id IN (${meetingIds.map(() => '?').join(', ')})`).all(model, ...meetingIds)
      : this.db.prepare(`SELECT id, meeting_id, kind, vector FROM library_chunks WHERE vector_model = ? AND ${live}`).all(model)
    return (rows as Row[]).filter((r) => r.vector != null).map((r) => ({ id: Number(r.id), meetingId: String(r.meeting_id), kind: kindOf(r.kind), vector: asVector(r.vector) }))
  }
  /** the chunks asked for, in the order asked */
  chunks(ids: number[]): LibraryChunk[] {
    const get = this.db.prepare('SELECT * FROM library_chunks WHERE id = ?')
    return ids.flatMap((id) => { const r = get.get(id) as Row | undefined; return r ? [toChunk(r)] : [] })
  }
  /** a meeting's transcript chunks in order */
  chunksOf(meetingId: string): LibraryChunk[] {
    return (this.db.prepare("SELECT * FROM library_chunks WHERE meeting_id = ? AND kind = 'transcript' ORDER BY start_ms").all(meetingId) as Row[]).map(toChunk)
  }

  /**
   * Chunks holding any of the words (the transcript's own search index), best match first; one entry a chunk.
   * meetingIds narrows it to those meetings; at gets where in each chunk its best line starts.
   */
  wordHits(words: string[], meetingIds?: string[], limit = 300, at?: Map<number, number>): number[] {
    if (!words.length || meetingIds?.length === 0) return []
    const match = words.map((w) => `"${w.replace(/"/g, '')}"`).join(' OR ')
    const within = meetingIds ? ` AND s.meeting_id IN (${meetingIds.map(() => '?').join(', ')})` : ''
    // Limit ranked lines before dropping unindexed lines or repeated chunks.
    const segs = this.db.prepare(`SELECT s.start_ms, (SELECT id FROM library_chunks
      WHERE meeting_id = s.meeting_id AND kind = 'transcript' AND start_ms <= s.start_ms ORDER BY start_ms DESC LIMIT 1) AS chunk
      FROM segments_fts JOIN segments s ON s.id = segments_fts.rowid
      WHERE segments_fts MATCH ? AND s.hidden = 0${within} ORDER BY segments_fts.rank LIMIT ?`).all(match, ...(meetingIds ?? []), limit) as Row[]
    const out = new Set<number>()
    for (const s of segs) {
      if (s.chunk == null || out.has(Number(s.chunk))) continue
      out.add(Number(s.chunk))
      at?.set(Number(s.chunk), Number(s.start_ms))
    }
    return [...out]
  }

  /** every finished meeting not in the Trash, newest first: what chat across meetings can search */
  finished(includeUnfinished = false, excludeDeferred = false): Array<{ id: string; title: string; startedAt: number; attendees: string[] }> {
    const resolve = peopleDirectory(this.db)
    return (this.db.prepare(`SELECT id, title, started_at, attendees FROM meetings WHERE ${includeUnfinished ? '1' : "state IN ('done', 'stopped')"}
      AND trashed_at IS NULL${excludeDeferred ? ' AND transcription_deferred = 0' : ''} ORDER BY started_at DESC, rowid DESC`).all() as Row[])
      .map((r) => ({ id: String(r.id), title: String(r.title), startedAt: Number(r.started_at), attendees: resolve(JSON.parse(String(r.attendees))).map((a) => a.name).filter(Boolean) }))
  }

  /** who was in each indexed meeting: the invited and everyone who spoke */
  people(): Array<{ meetingId: string; people: string[] }> {
    return (this.db.prepare('SELECT meeting_id, people FROM library_sources').all() as Row[]).map((r) => ({ meetingId: String(r.meeting_id), people: JSON.parse(String(r.people)) }))
  }

  /** The picker starts with a few of each kind and can reveal the remaining matches. */
  targets(query = ''): ContextTarget[] {
    const typed = query !== ''
    const folders = this.db.prepare(`SELECT id,name FROM folders WHERE instr(lower(name),lower(?)) > 0
      ORDER BY ${typed ? 'name' : '(SELECT MAX(added_at) FROM folder_meetings WHERE folder_id = folders.id) DESC, created_at DESC'} LIMIT 40`).all(query) as Row[]
    const meetings = this.db.prepare("SELECT id,title,started_at FROM meetings WHERE trashed_at IS NULL AND instr(lower(title),lower(?)) > 0 ORDER BY started_at DESC LIMIT 40")
      .all(query) as Row[]
    return [...meetings.map(r => ({ kind: 'meeting' as const, id: String(r.id), title: String(r.title), startedAt: Number(r.started_at) })),
      ...folders.map(r => ({ kind: 'folder' as const, id: String(r.id), title: String(r.name) }))]
  }
  describe(chips: ContextChip[]): ContextTarget[] {
    return chips.map(c => {
      const r = (c.kind === 'meeting' ? this.db.prepare('SELECT title FROM meetings WHERE id = ?') : this.db.prepare('SELECT name AS title FROM folders WHERE id = ?')).get(c.id) as Row | undefined
      return { ...c, title: String(r?.title ?? '').trim() }
    })
  }
  scope(chips: ContextChip[]) {
    return chipScope(chips, id => !!this.db.prepare('SELECT 1 FROM meetings WHERE id = ? AND trashed_at IS NULL').get(id),
      // a folder chip stands for its subfolders too
      id => (this.db.prepare(`SELECT DISTINCT meeting_id FROM folder_meetings WHERE folder_id IN ${SUBTREE('SELECT ?')}`).all(id) as Row[]).map(r => String(r.meeting_id)))
  }
  current(chips: ContextChip[], fresh = false): string {
    const key = contextKey(chips)
    const row = this.db.prepare('SELECT id FROM conversations WHERE current_key = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1').get(key) as Row | undefined
    if (row && !fresh) return String(row.id)
    this.db.exec('SAVEPOINT current_conversation')
    try {
      const id = this.createConversation('')
      this.setContext(id, chips)
      this.db.exec('RELEASE current_conversation'); return id
    } catch (e) { this.db.exec('ROLLBACK TO current_conversation; RELEASE current_conversation'); throw e }
  }
  setContext(id: string, chips: ContextChip[]) {
    const chat = this.conversation(id)
    if (!chat) throw new Error('Conversation not found')
    if (chat.firstChips !== null) {
      const pending = attachContext([], chips).filter(c => !chat.chips.some(s => s.kind === c.kind && s.id === c.id))
      if (chat.chips.length + pending.length > 40) throw new Error('Too many context attachments')
      this.db.prepare('UPDATE conversations SET draft_chips = ? WHERE id = ?').run(JSON.stringify(pending), id)
      return
    }
    this.writeScope(id, attachContext([], chips))
  }
  removeContext(id: string, chip: ContextChip) {
    const chat = this.conversation(id)
    if (!chat) throw new Error('Conversation not found')
    const keep = (c: ContextChip) => c.kind !== chip.kind || c.id !== chip.id
    if (chat.chips.some(c => !keep(c))) this.writeScope(id, chat.chips.filter(keep))
    else this.setContext(id, chat.draftChips.filter(keep))
  }
  private writeScope(id: string, chips: ContextChip[]) {
    const key = contextKey(chips)
    this.db.exec('SAVEPOINT context_chips')
    try {
      this.db.prepare('UPDATE conversations SET current_key = NULL WHERE current_key = ?').run(key)
      this.db.prepare('UPDATE conversations SET chips = ?, current_key = ? WHERE id = ?').run(JSON.stringify(chips), key, id)
      this.db.exec('RELEASE context_chips')
    } catch (e) { this.db.exec('ROLLBACK TO context_chips; RELEASE context_chips'); throw e }
  }
  setDraft(id: string, draft: string) {
    if (!this.db.prepare('UPDATE conversations SET draft = ? WHERE id = ?').run(draft, id).changes) throw new Error('Conversation not found')
  }
  conversations(): ConversationRow[] {
    return (this.db.prepare('SELECT * FROM conversations ORDER BY updated_at DESC, rowid DESC').all() as Row[]).map(toConversation)
  }
  conversation(id: string): ConversationRow | undefined {
    const r = this.db.prepare('SELECT * FROM conversations WHERE id = ?').get(id) as Row | undefined
    return r ? toConversation(r) : undefined
  }
  createConversation(title: string, now = Date.now()): string {
    const id = randomUUID()
    this.db.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(id, title, now, now)
    return id
  }
  renameConversation(id: string, title: string) { this.db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run(title, id) }
  deleteConversation(id: string) { this.db.prepare('DELETE FROM conversations WHERE id = ?').run(id) }

  turns(conversationId: string): TurnRow[] {
    return (this.db.prepare('SELECT * FROM conversation_turns WHERE conversation_id = ? ORDER BY id').all(conversationId) as Row[])
      .map((r) => ({ id: Number(r.id), question: String(r.question), answer: String(r.answer), stopped: Number(r.stopped) === 1, waitingModel: Number(r.waiting_model) === 1, scope: r.scope == null ? undefined : JSON.parse(String(r.scope)), sources: JSON.parse(String(r.sources)), ...(r.steps == null ? {} : { steps: JSON.parse(String(r.steps)) }), ...(r.ask_beta == null ? {} : { askBeta: r.ask_beta === 1 }) }))
  }
  /** a question asked: the conversation comes to the top of the list */
  addTurn(conversationId: string, question: string, now = Date.now(), waitingModel = false): number {
    this.db.exec('SAVEPOINT ask_turn')
    try {
      const id = Number(this.db.prepare('INSERT INTO conversation_turns (conversation_id, question, asked_at, waiting_model) VALUES (?, ?, ?, ?)').run(conversationId, question, now, waitingModel ? 1 : 0).lastInsertRowid)
      const chat = this.conversation(conversationId)!
      const chips = attachContext(chat.chips, chat.draftChips)
      if (chat.draftChips.length) this.writeScope(conversationId, chips)
      this.db.prepare('UPDATE conversation_turns SET scope = ? WHERE id = ?').run(JSON.stringify(this.describe(chips)), id)
      this.db.prepare("UPDATE conversations SET updated_at = ?, first_chips = coalesce(first_chips, chips), draft = '', draft_chips = '[]' WHERE id = ?").run(now, conversationId)
      this.db.exec('RELEASE ask_turn'); return id
    } catch (e) { this.db.exec('ROLLBACK TO ask_turn; RELEASE ask_turn'); throw e }
  }
  setTurn(id: number, answer: string, stopped: boolean, sources: LibrarySource[], steps?: AgentStep[], askBeta?: boolean) {
    this.db.prepare('UPDATE conversation_turns SET answer = ?, stopped = ?, sources = ?, steps = ?, ask_beta = ?, waiting_model = 0 WHERE id = ?').run(answer, stopped ? 1 : 0, JSON.stringify(sources), steps ? JSON.stringify(steps) : null, askBeta === undefined ? null : Number(askBeta), id)
  }
  saveAction(id: number, steps: AgentStep[]) {
    const action = steps.find(s => s.action)?.action
    const undoRename = action?.kind === 'rename' && !action.undone ? action.meetingId : null
    const saved = this.db.prepare('UPDATE conversation_turns SET steps = ?, undo_rename = ? WHERE id = ?').run(JSON.stringify(steps), undoRename, id)
    if (!saved.changes) throw new Error('Turn not found')
  }
  canUndoRename(id: number, meetingId: string, title: string) {
    return !!this.each(`SELECT 1 FROM conversation_turns t JOIN meetings m ON m.id = t.undo_rename
      WHERE t.id = ? AND m.id = ? AND m.title = ? AND m.title_source = 'user' AND m.trashed_at IS NULL`).get(id, meetingId, title)
  }
  setTurnMode(id: number, on: boolean) { this.db.prepare('UPDATE conversation_turns SET ask_beta = ? WHERE id = ?').run(Number(on), id) }
  waitingTurns(): Array<{ conversationId: string; id: number; question: string }> {
    return (this.db.prepare('SELECT conversation_id, id, question FROM conversation_turns WHERE waiting_model = 1 ORDER BY id').all() as Row[])
      .map(r => ({ conversationId: String(r.conversation_id), id: Number(r.id), question: String(r.question) }))
  }
  startTurn(id: number) { this.db.prepare('UPDATE conversation_turns SET waiting_model = 0 WHERE id = ?').run(id) }
  deleteTurn(id: number) { this.db.prepare('DELETE FROM conversation_turns WHERE id = ?').run(id) }
}
