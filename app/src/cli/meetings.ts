import type { Meeting } from '../main/store'
import { folderPath } from '../shared/folderTree'
import { CliError } from './errors'
import { dateOf, type Options } from './args'
import type { Context } from './context'

function meetingRows(ctx: Context, where = '', params: Array<string | number> = []): Meeting[] {
  return ctx.store.db.prepare(`SELECT m.* FROM meetings m WHERE m.trashed_at IS NULL ${where} ORDER BY m.started_at DESC, m.id DESC`).all(...params).map(r => ({
    transcriptionState: r.transcription_state as Meeting['transcriptionState'], transcriptionPending: !!r.transcription_pending, transcriptionDeferred: !!r.transcription_deferred, transcribedWith: r.transcribed_with == null ? null : String(r.transcribed_with), transcribedAt: r.transcribed_at == null ? null : Number(r.transcribed_at),
    id: String(r.id), title: String(r.title), startedAt: Number(r.started_at), endedAt: r.ended_at == null ? null : Number(r.ended_at), eventId: r.event_id == null ? null : String(r.event_id), app: r.app == null ? null : String(r.app), attendees: JSON.parse(String(r.attendees)), state: r.state as Meeting['state'], language: r.language == null ? null : String(r.language), titleSource: r.title_source as Meeting['titleSource'], ...(r.duration_ms == null ? {} : { durationMs: Number(r.duration_ms) }),
  }))
}
export const allMeetings = (ctx: Context) => meetingRows(ctx)
export function meetingRef(ctx: Context, ref: string): Meeting {
  const meetings = allMeetings(ctx)
  const exact = meetings.find(m => m.id === ref)
  if (exact) return exact
  const matches = ref === 'latest' ? meetings.slice(0, 1) : ref.length >= 4 ? meetings.filter(m => m.id.startsWith(ref)) : []
  if (!matches.length) throw new CliError(`No meeting matches ${ref}. Use yogurt meetings to find its id.`, 3)
  if (matches.length > 1) throw new CliError(`Ambiguous meeting ${ref}:\n${matches.map(m => `${m.id}  ${m.title}`).join('\n')}`, 3)
  return matches[0]
}
export function folderRef(ctx: Context, ref: string): string {
  const folders = ctx.store.folders()
  const exact = folders.find(f => f.id === ref)
  if (exact) return exact.id
  const found = folders.filter(f => f.name.toLocaleLowerCase() === ref.toLocaleLowerCase() || folderPath(folders, f.id).toLocaleLowerCase() === ref.toLocaleLowerCase())
  if (found.length !== 1) throw new CliError(found.length ? `Ambiguous folder: ${found.map(f => `${folderPath(folders, f.id)} (${f.id})`).join(', ')}` : `No folder matches ${ref}`, 3)
  return found[0].id
}
export function filteredMeetings(ctx: Context, options: Options): Meeting[] {
  const from = options.since ? dateOf(String(options.since), ctx.now()) : -Infinity
  const to = options.until ? dateOf(String(options.until), ctx.now(), true) : Infinity
  if (from >= to) throw new CliError('--since must be before --until', 2)
  const clauses = ['AND m.started_at >= ? AND m.started_at < ?']
  const params: Array<string | number> = [Number.isFinite(from) ? from : -8640000000000000, Number.isFinite(to) ? to : 8640000000000000]
  if (options.folder) {
    clauses.push('AND m.id IN (SELECT value FROM json_each(?))')
    params.push(JSON.stringify(ctx.store.folderMeetingIds(folderRef(ctx, String(options.folder)))))
  }
  if (options.person) {
    clauses.push(`AND (EXISTS (SELECT 1 FROM json_each(m.attendees) p WHERE instr(lower(json_extract(p.value, '$.name')), ?) > 0 OR instr(lower(json_extract(p.value, '$.email')), ?) > 0) OR EXISTS (SELECT 1 FROM segments s WHERE s.meeting_id = m.id AND s.hidden = 0 AND instr(lower(s.speaker), ?) > 0))`)
    params.push(...Array<string>(3).fill(String(options.person).toLocaleLowerCase()))
  }
  if (options.query) {
    clauses.push('AND m.id IN (SELECT value FROM json_each(?))')
    params.push(JSON.stringify(ctx.store.searchMatches(String(options.query), {}).map(m => m.meetingId)))
  }
  return meetingRows(ctx, clauses.join(' '), params)
}
