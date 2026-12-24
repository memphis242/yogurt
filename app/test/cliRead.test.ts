import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../src/main/store'
import { chooseModelsFolder, modelsFolderFor } from '../src/main/paths'
import { argumentsOf, dateOf, offsetOf } from '../src/cli/args'
import { profileFolder, openLibrary } from '../src/cli/profile'
import { meetingRef } from '../src/cli/meetings'
import { createContext } from '../src/cli/context'
import type { CliActivity } from '../src/shared/cliProtocol'
import { readCommand } from '../src/cli/read'
import { statusCommand } from '../src/cli/appCommands'
import { AUDIO_SPEAKER } from '../src/shared/audioUpload'
import { toMarkdownFile } from '../src/shared/exportNotes'
import { CliError } from '../src/cli/errors'
import { excerpt, searchPassages } from '../src/cli/search'
import { Library } from '../src/main/library/store'
import { chunkNotes, chunkTranscript } from '../src/main/library/chunks'

const dirs: string[] = [], stores: Store[] = []
afterEach(() => { stores.splice(0).forEach(s => s.close()); dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })) })
export function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'yogurt-cli-')); dirs.push(dir)
  const file = join(dir, 'yogurt.db'), writer = new Store(file)
  const base = { startedAt: Date.parse('2026-12-01T10:00:00Z'), endedAt: Date.parse('2026-12-01T10:47:00Z'), state: 'done' as const, app: null, eventId: null, attendees: [{ name: 'Ann Lee', email: 'ann@example.com' }] }
  const older = writer.createMeeting({ ...base, title: 'Travel budget' }, 'abcd1111-1111-4111-8111-111111111111')
  const latest = writer.createMeeting({ ...base, startedAt: base.startedAt + 86400000, title: 'Launch plan' }, 'abcd2222-2222-4222-8222-222222222222')
  const trash = writer.createMeeting({ ...base, startedAt: base.startedAt + 2 * 86400000, title: 'Deleted travel' }, 'trash111-1111-4111-8111-111111111111')
  writer.trashMeeting(trash.id)
  writer.setNotes(older.id, { mine: '<mine>Watch travel spending.</mine>', enhanced: '## Budget\n<mine>Travel stays flat.</mine>' })
  writer.setNotes(latest.id, { mine: 'Launch checklist: shipping in January.' })
  writer.addSegments([
    { meetingId: older.id, track: 'me', speaker: 'me', startMs: 5000, endMs: 8000, text: 'Can we cut travel?' },
    { meetingId: older.id, track: 'them', speaker: 'Ann Lee', startMs: 65000, endMs: 68000, text: 'Travel spending stays flat.' },
    { meetingId: older.id, track: 'me', speaker: 'me', startMs: 69000, endMs: 70000, text: 'hidden echo', hidden: true },
    { meetingId: older.id, track: 'them', speaker: AUDIO_SPEAKER, startMs: 71000, endMs: 72000, text: 'Recorded sound' },
  ])
  const parent = writer.createFolder('Work'), child = writer.createFolder('Client', undefined, undefined, parent.id)
  writer.addToFolder(child.id, older.id)
  writer.close()
  const store = openLibrary(dir); stores.push(store)
  const ctx = createContext(store, dir, join(dir, 'models'), { json: true })
  let stdout = '', stderr = ''
  ctx.out = s => { stdout += s }; ctx.err = s => { stderr += s }; ctx.myName = 'Sam'; ctx.now = () => Date.parse('2026-12-23T10:00:00Z')
  const command = (argv: string[], activity: CliActivity[] = []) => { stdout = ''; stderr = ''; readCommand(ctx, argumentsOf(argv), activity); return JSON.parse(stdout) }
  return { ctx, dir, older, latest, trash, parent, child, command, stdout: () => stdout, stderr: () => stderr }
}

describe('CLI paths and arguments', () => {
  it('resolves profiles without consulting Electron', () => {
    expect(profileFolder('linux', {}, '/home/sam')).toBe('/home/sam/.config/Yogurt')
    expect(profileFolder('linux', { XDG_CONFIG_HOME: '/config' }, '/home/sam')).toBe('/config/Yogurt')
    expect(profileFolder('darwin', {}, '/Users/sam')).toBe('/Users/sam/Library/Application Support/Yogurt')
    expect(profileFolder('win32', { APPDATA: 'C:\\Roaming' }, 'C:\\Users\\sam')).toBe('C:\\Roaming\\Yogurt')
    expect(profileFolder('linux', { YOGURT_USER_DATA: '/chosen' }, '/home/sam')).toBe('/chosen')
  })
  it('shares the models rule with the app, including UTF-16 installer choices', () => {
    const { dir } = fixture()
    expect(chooseModelsFolder(dir, {})).toBe(join(dir, 'models'))
    expect(chooseModelsFolder(dir, { YOGURT_MODELS_DIR: '/models' }, '/installer')).toBe('/models')
    expect(chooseModelsFolder(dir, { YOGURT_MODELS_DIR: 'relative' }, '/installer')).toBe('/installer')
    writeFileSync(join(dir, 'models-dir.txt'), Buffer.concat([Buffer.from([255, 254]), Buffer.from('/installer\r\n', 'utf16le')]))
    expect(modelsFolderFor(dir, {})).toBe('/installer')
    writeFileSync(join(dir, 'models-dir.txt'), '../relative')
    expect(modelsFolderFor(dir, {})).toBe(join(dir, 'models'))
  })
  it('validates dates, offsets, option scope and positional arguments', () => {
    const now = Date.parse('2026-12-23T10:00:00Z')
    expect(dateOf('7d', now)).toBe(now - 7 * 86400000)
    expect(dateOf('2w', now)).toBe(now - 14 * 86400000)
    expect(dateOf('2026-12-01', now, true) - dateOf('2026-12-01', now)).toBe(86400000)
    expect(() => dateOf('2026-02-30', now)).toThrow(CliError)
    expect(offsetOf('01:05')).toBe(65000)
    expect(offsetOf('1:02:03')).toBe(3723000)
    expect(() => offsetOf('1:60')).toThrow(CliError)
    for (const args of [['unknown'], ['constructor'], ['toString'], ['search', '  '], ['show'], ['folders', '--limit', '4'], ['search', 'topic', '--in', 'title'], ['meetings', '--bogus']]) expect(() => argumentsOf(args)).toThrow(CliError)
    expect(argumentsOf(['--profile', '/library', 'ls', '--json']).command).toBe('meetings')
  })
})
describe('CLI reads a closed WAL library', () => {
  it('resolves full ids, unique prefixes and latest, without showing trashed meetings', () => {
    const f = fixture()
    expect(meetingRef(f.ctx, f.older.id).id).toBe(f.older.id)
    expect(meetingRef(f.ctx, 'abcd1').id).toBe(f.older.id)
    expect(meetingRef(f.ctx, 'latest').id).toBe(f.latest.id)
    for (const ref of ['abcd', 'abc', f.trash.id, 'missing']) expect(() => meetingRef(f.ctx, ref)).toThrow(CliError)
    expect(() => f.ctx.store.db.prepare('DELETE FROM meetings').run()).toThrow()
  })
  it('returns list, folder tree, details, notes, summary, transcript and export data', async () => {
    const f = fixture()
    expect(f.command(['meetings']).map((m: { id: string }) => m.id)).toEqual([f.latest.id, f.older.id])
    expect(f.command(['meetings', '--folder', 'Work', '--person', 'ann@example.com', '--query', 'travel', '--since', '2026-12-01', '--until', '2026-12-01']).map((m: { id: string }) => m.id)).toEqual([f.older.id])
    expect(f.command(['meetings', '--limit', '1'])).toHaveLength(1)
    expect(f.command(['meetings', '--all', '--limit', '1'])).toHaveLength(2)
    expect(f.command(['folders']).map((f: { depth: number; count: number }) => [f.depth, f.count])).toEqual([[0, 1], [1, 1]])
    expect(f.command(['show', 'latest']).notes).toContain('Launch checklist')
    expect(f.command(['show', 'abcd1', '--all']).transcript_lines).toHaveLength(3)
    expect(f.command(['summary', 'abcd1']).text).toContain('Travel stays flat.')
    expect(f.command(['notes', 'abcd1']).text).not.toContain('<mine>')
    expect(() => f.command(['summary', 'latest'])).toThrow(CliError)
    const lines = f.command(['transcript', 'abcd1'])
    expect(lines.map((l: { speaker: string }) => l.speaker)).toEqual(['Sam', 'Ann Lee', 'Audio'])
    expect(lines[0].is_me).toBe(true)
    expect(f.command(['transcript', 'abcd1', '--from', '01:00', '--to', '01:10'])).toHaveLength(1)
    expect(() => f.command(['transcript', 'abcd1', '--from', '02:00', '--to', '01:00'])).toThrow(CliError)
    const markdown = f.command(['export', 'abcd1']).markdown
    expect(markdown).toBe(toMarkdownFile(f.older, f.ctx.store.notes(f.older.id).enhanced!, f.ctx.store.segments(f.older.id)))
    const file = join(f.dir, 'export.md')
    f.command(['export', 'abcd1', '-o', file])
    expect(readFileSync(file, 'utf8')).toBe(markdown)
    expect(() => f.command(['export', 'abcd1', '-o', file])).toThrow(CliError)
    f.command(['export', 'abcd1', '-o', file, '--force', '--my-notes'])
    expect(readFileSync(file, 'utf8')).toContain('Watch travel')
    f.command(['meetings'])
    await statusCommand(f.ctx)
    const status = JSON.parse(f.stdout().split('\n').filter(Boolean).at(-1)!)
    expect(status.meetings).toBe(2)
    expect(status.desktop.running).toBe(false)
    expect(status.search.with_chunks).toBe(0)
  })
  it('refuses missing and old libraries without making tables', () => {
    const { dir } = fixture(), missing = join(dir, 'missing')
    expect(() => openLibrary(missing)).toThrow(CliError)
    const old = join(dir, 'old'); mkdirSync(old)
    const db = new DatabaseSync(join(old, 'yogurt.db')); db.exec('CREATE TABLE meetings (id TEXT)'); db.close()
    expect(() => openLibrary(old)).toThrow(CliError)
    const reader = new DatabaseSync(join(old, 'yogurt.db'), { readOnly: true })
    expect(reader.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toHaveLength(1)
    reader.close()
  })
})


describe('CLI passage search', () => {
  function indexed() {
    const f = fixture()
  expect(f.command(['show', f.older.id])).toMatchObject({ has_summary: true, has_transcript: true, transcript: { state: 'done', model: null, at: null }, summary: { state: 'done', model: null, at: null } })
  const writer = new Store(join(f.dir, 'yogurt.db')), library = new Library(writer.db)
    const notes = writer.notes(f.older.id)
    library.setChunks(f.older.id, 'fixture', ['Ann Lee'], [...chunkTranscript(writer.segments(f.older.id)), ...chunkNotes(notes.enhanced!, 'summary'), ...chunkNotes(notes.mine, 'mine')])
    for (const c of library.chunksOf(f.older.id)) library.setVector(c.id, 'test-model', new Float32Array([1, 0]))
    const summary = writer.db.prepare("SELECT id FROM library_chunks WHERE kind = 'summary'").get()!
    library.setVector(Number(summary.id), 'test-model', new Float32Array([0.95, 0.31225]))
    writer.close()
    const query = vi.fn(async () => new Float32Array([1, 0]))
    const deps = { embedder: async () => ({ model: () => 'test-model', query, unload: async () => {} }), floor: 0.7 }
    return { ...f, deps, query }
  }
  it('keeps a late matching phrase in a long passage excerpt', () => {
    const text = 'The project team reviewed delivery dates, staffing and outstanding work. '.repeat(30) + 'Runway financing is approved.'
    expect(excerpt(text, ['financing'], false)).toContain('Runway financing is approved.')
    expect(excerpt(text, ['financing'], true)).toBe(text)
  })
  it('finds words with no chunks, excludes hidden and trashed lines, and respects scope and kind', async () => {
    const f = fixture()
    const found = await searchPassages(f.ctx, 'travel', { 'words-only': true })
    expect(new Set(found.map(h => h.kind))).toEqual(new Set(['transcript', 'summary', 'notes']))
    expect(found.every(h => h.meeting_id === f.older.id && h.found.join() === 'words')).toBe(true)
    expect(await searchPassages(f.ctx, 'hidden echo', { 'words-only': true })).toEqual([])
    expect(await searchPassages(f.ctx, 'travel', { 'words-only': true, person: 'nobody' })).toEqual([])
    expect((await searchPassages(f.ctx, 'travel', { 'words-only': true, folder: 'Work', in: ['summary'] })).map(h => h.kind)).toEqual(['summary'])
    expect(await searchPassages(f.ctx, 'impossibleword', { 'words-only': true })).toEqual([])
    expect(f.stderr()).toBe('')
    expect((await searchPassages(f.ctx, 'Launch plan', { 'words-only': true })).some(h => h.meeting_id === f.latest.id)).toBe(true)
  })
  it('embeds once, ranks by meaning and fuses passages found both ways', async () => {
    const f = indexed()
    const meaning = await searchPassages(f.ctx, 'airfare expenditure', {}, f.deps)
    expect(meaning.map(h => h.kind)).toEqual(['transcript', 'summary'])
    expect(meaning.every(h => h.found.join() === 'meaning')).toBe(true)
    expect(f.query).toHaveBeenCalledTimes(1)
    const fused = await searchPassages(f.ctx, 'travel', {}, f.deps)
    expect(fused[0].found).toEqual(['words', 'meaning'])
    expect(fused[0].score).toBeGreaterThan(fused.at(-1)!.score)
    expect((await searchPassages(f.ctx, 'airfare', { in: ['summary'], full: true }, f.deps)).map(h => h.kind)).toEqual(['summary'])
    expect(await searchPassages(f.ctx, 'airfare', {}, { ...f.deps, floor: 1.1 })).toEqual([])
  })
  it('degrades for a missing model, missing vectors and an unloadable engine, but stays silent for words-only', async () => {
    const f = fixture()
    expect(await searchPassages(f.ctx, 'travel', {})).not.toEqual([])
    expect(f.stderr().trim().split('\n')).toHaveLength(1)
    await searchPassages(f.ctx, 'travel', {}, { embedder: async () => ({ model: () => 'other-model', query: async () => undefined, unload: async () => {} }) })
    expect(f.stderr().trim().split('\n')).toHaveLength(2)
    await searchPassages(f.ctx, 'travel', {}, { embedder: async () => { throw new Error('Native engine cannot load') } })
    expect(f.stderr().trim().split('\n')).toHaveLength(3)
    const unused = vi.fn(async () => { throw new Error('must not run') })
    await searchPassages(f.ctx, 'travel', { 'words-only': true }, { embedder: unused })
    expect(unused).not.toHaveBeenCalled()
    expect(f.stderr().trim().split('\n')).toHaveLength(3)
  })
})

it('lists and shows provenance, persisted states, recordings and live activity as data', () => {
  const f = fixture(), writer = new Store(join(f.dir, 'yogurt.db'))
  const at = Date.parse('2026-12-03T12:00:00Z')
  writer.updateMeeting(f.older.id, { transcribedWith: 'whisper-small', transcribedAt: at, language: 'english', durationMs: 90000, transcriptionState: 'done' })
  writer.setNotes(f.older.id, { enhanced: 'Plan', summaryModel: 'claude', summarizedAt: at + 1000, edited: true })
  mkdirSync(join(f.dir, 'meetings', f.older.id), { recursive: true })
  writeFileSync(join(f.dir, 'meetings', f.older.id, 'them.ogg'), 'saved audio')
  const states = ['transcribing', 'error', 'stopped', 'queued', 'none'] as const
  const rows = states.map((state, i) => {
    const row = writer.createMeeting({ title: state, startedAt: at + i, endedAt: at + i + 1000, state: 'done', attendees: [], eventId: null, app: null })
    if (state !== 'none') writer.updateMeeting(row.id, { transcriptionState: state })
    return row
  })
  writer.close()
  const activity: CliActivity[] = [{ id: rows[0].id, transcription: { state: 'transcribing', model: 'whisper-small', ms: 250, ofMs: 1000 }, summary: { state: 'waiting' } }, { id: f.older.id, summary: { state: 'writing' } }]
  const data = f.command(['meetings', '--json'], activity)
  const done = data.find((m: { id: string }) => m.id === f.older.id)
  expect(done).toMatchObject({ has_summary: true, has_transcript: true, duration_ms: 90000,
    transcript: { state: 'done', lines: 3, language: 'english', model: 'whisper-small', at: new Date(at).toISOString(), recording: true },
    summary: { state: 'writing', model: 'claude', at: new Date(at + 1000).toISOString(), edited: true } })
  for (const [i, row] of rows.entries()) {
    const list = data.find((m: { id: string }) => m.id === row.id)
    const shown = f.command(['show', row.id, '--json'], activity)
    expect(shown.transcript).toEqual(list.transcript)
    expect(shown.summary).toEqual(list.summary)
    expect(list.transcript).toMatchObject({ state: states[i], model: null, at: null, recording: false })
  }
  expect(data.find((m: { id: string }) => m.id === rows[0].id)).toMatchObject({ transcript: { ms: 250, of_ms: 1000, active_model: 'whisper-small' }, summary: { state: 'waiting' } })
  expect(f.command(['show', f.latest.id]).transcript).toMatchObject({ state: 'none', model: null, at: null, recording: false })
  expect(f.command(['meetings', '--brief'])).toEqual(f.command(['meetings']))
})
