import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import catalog from '../../../catalog/catalog.json'
import type { CliActivity } from '../shared/cliProtocol'
import { hasRecordedAudio } from '../main/audio'
import { folderPath, folderRows } from '../shared/folderTree'
import { AUDIO_SPEAKER } from '../shared/audioUpload'
import { isMine, micVoice } from '../shared/micVoice'
import { toMarkdownFile } from '../shared/exportNotes'
import { meetingLink } from '../main/meetingLink'
import type { Meeting } from '../main/store'
import type { Context } from './context'
import { output } from './context'
import { limitOf, offsetOf, type Arguments, type Options } from './args'
import { filteredMeetings, meetingRef } from './meetings'
import { cleanNotes, localDate, duration, offset, cut, wrap } from './format'
import { CliError } from './errors'

export function transcriptLines(ctx: Context, id: string, options: Options = {}) {
  const from = options.from ? offsetOf(String(options.from)) : 0
  const to = options.to ? offsetOf(String(options.to)) : Infinity
  if (from > to) throw new CliError('--from must not be after --to', 2)
  return ctx.store.segments(id).filter(s => s.endMs >= from && s.startMs <= to).map(s => ({ start_ms: s.startMs, end_ms: s.endMs, speaker: s.speaker === AUDIO_SPEAKER ? 'Audio' : s.track === 'me' ? micVoice(s) || ctx.myName || 'You' : s.speaker || 'Them', is_me: s.speaker !== AUDIO_SPEAKER && isMine(s), text: s.text }))
}
const transcriptText = (lines: ReturnType<typeof transcriptLines>) => lines.map(s => `[${offset(s.start_ms)}] ${s.speaker}: ${s.text}`).join('\n')
const iso = (at?: number | null) => at == null ? null : new Date(at).toISOString()
/**
 * What is known about a meeting. live: what a running Yogurt says is going on right now (undefined: none answered, so
 * a transcription the library still calls under way is waiting for Yogurt to run again).
 */
export function meetingData(ctx: Context, m: Meeting, live?: CliActivity[]) {
  const notes = ctx.store.notes(m.id), activity = live?.find(a => a.id === m.id)
  const lines = Number(ctx.store.db.prepare('SELECT count(*) AS n FROM segments WHERE meeting_id = ? AND hidden = 0').get(m.id)?.n ?? 0)
  const hasSummary = !!notes.enhanced?.trim()
  return { id: m.id, title: m.title, started_at: new Date(m.startedAt).toISOString(), duration_ms: m.durationMs ?? Math.max(0, (m.endedAt ?? m.startedAt) - m.startedAt), people: m.attendees, folders: ctx.store.foldersOf(m.id).map(f => ({ id: f.id, name: folderPath(ctx.store.folders(), f.id) })), has_summary: hasSummary, has_transcript: lines > 0, link: meetingLink(m.id),
    transcript: { state: activity?.transcription?.state ?? m.transcriptionState ?? (m.transcriptionPending ? 'queued' : lines ? 'done' : 'none'), active: !!activity?.transcription, lines, language: m.language, model: m.transcribedWith ?? null, at: iso(m.transcribedAt), recording: hasRecordedAudio(join(ctx.profile, 'meetings', m.id)), ...(activity?.transcription ? { ms: activity.transcription.ms, of_ms: activity.transcription.ofMs, active_model: activity.transcription.model } : {}) },
    summary: { state: activity?.summary?.state ?? (hasSummary ? 'done' : 'none'), model: notes.summaryModel ?? null, at: iso(notes.summarizedAt), edited: notes.edited },
  }
}
type MeetingData = ReturnType<typeof meetingData>
const speechName = (id: string) => id.split(', ').map(part => [...catalog.asr, catalog.parakeet].find(m => m.id === part)?.name ?? part).join(', ')
const notesName = (spec: string) => {
  if (spec.startsWith('local:')) { const [id, quant] = spec.slice(6).split('/'); const model = catalog.models.find(m => m.id === id); if (model) return model.name + (quant ? ` (${quant})` : '') }
  return ({ claude: 'Claude', codex: 'ChatGPT', server: 'Model server' } as Record<string, string>)[spec] ?? spec
}
const languageName = (code: string | null) => {
  if (!code) return undefined
  try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) ?? code } catch { return code }
}
const facts = (...parts: Array<string | false | null | undefined>) => parts.filter(Boolean).join(' · ')
/** a transcription that is not done: what the library's state means to someone reading a terminal */
const TRANSCRIPT_STATES: Record<string, string> = {
  manual: 'waiting to be started in Yogurt', preparing: 'preparing the recording', queued: 'waiting for its turn', 'waiting-model': 'waiting for the speech model',
  'waiting-recording': 'waiting for the recording going on to end', transcribing: 'being transcribed', stopped: 'stopped part way', error: 'failed',
}
const SUMMARY_STATES: Record<string, string> = { waiting: 'waiting for its turn', loading: 'loading the notes model', writing: 'being written' }
function transcriptFacts(m: MeetingData): string {
  const t = m.transcript
  const saved = t.lines ? facts(`${t.lines} ${t.lines === 1 ? 'line' : 'lines'}`, languageName(t.language), t.model ? speechName(t.model) : 'model not recorded', t.at && localDate(Date.parse(t.at))) : ''
  const recording = t.recording ? 'recording kept' : 'no recording kept'
  if (t.state === 'done' || t.state === 'none') return facts(saved || 'none', recording)
  const progress = 'ms' in t && t.ms != null ? ` ${offset(t.ms)} of ${offset(t.of_ms ?? 0)}` : ''
  const model = 'active_model' in t && t.active_model ? ` with ${speechName(t.active_model)}` : ''
  // the library still calls it under way, and no Yogurt is running to do it
  const idle = !t.active && ['preparing', 'queued', 'transcribing', 'waiting-model', 'waiting-recording'].includes(t.state)
  return facts(idle ? 'waiting for Yogurt to run again' : (TRANSCRIPT_STATES[t.state] ?? t.state) + progress + model, saved && `in place: ${saved}`, recording)
}
function summaryFacts(m: MeetingData): string {
  const s = m.summary
  const saved = m.has_summary ? facts(s.model ? notesName(s.model) : 'written, model not recorded', s.at && localDate(Date.parse(s.at)), s.edited && 'edited since') : ''
  if (s.state === 'done' || s.state === 'none') return saved || 'none'
  return facts(SUMMARY_STATES[s.state] ?? s.state, saved && `in place: ${saved}`)
}
const LABEL = 14
function meetingHeader(ctx: Context, m: MeetingData, brief = false): string {
  const head = `${m.id.slice(0, 8)}  ${localDate(Date.parse(m.started_at))}  ${duration(m.duration_ms)}`
  if (brief) return cut(`${head}  ${m.title}`, ctx.width)
  const oneLine = Array.from(`${head}  ${m.title}`).length <= ctx.width
  const people = m.people.slice(0, 3).map(p => p.name || p.email).join(', ') + (m.people.length > 3 ? ` +${m.people.length - 3}` : '')
  const rows: Array<[string, string]> = [['Folders', m.folders.map(f => f.name).join(', ')], ['People', people], ['Transcript', transcriptFacts(m)], ['Summary', summaryFacts(m)]]
  // a value never starts under its label on a terminal too narrow for two columns
  const indent = ctx.width >= LABEL + 20 ? LABEL : 4
  return [oneLine ? `${head}  ${m.title}` : `${head}\n${wrap(m.title, ctx.width)}`, ...rows.filter(([, value]) => value).map(([label, value]) => {
    const [first, ...rest] = wrap(indent === LABEL ? value : `${label}: ${value}`, ctx.width - indent).split('\n')
    return [(indent === LABEL ? `  ${label.padEnd(LABEL - 2)}` : '  ') + first, ...rest.map(line => ' '.repeat(indent) + line)].join('\n')
  })].join('\n')
}
export function readCommand(ctx: Context, parsed: Arguments, live?: CliActivity[]): void {
  const { command, options, args } = parsed
  switch (command) {
    case 'meetings': {
      const limit = limitOf(options.limit, 20)
      const data = filteredMeetings(ctx, options).slice(0, options.all ? undefined : limit).map(m => meetingData(ctx, m, live))
      const text = data.length ? data.map(m => meetingHeader(ctx, m, !!options.brief)).join(options.brief ? '\n' : '\n\n') : 'No meetings found.'
      ctx.out(ctx.json ? JSON.stringify(data) + '\n' : text + '\n')
      return
    }
    case 'folders': {
      const data = folderRows(ctx.store.folders()).map(({ folder, depth }) => ({ id: folder.id, name: folder.name, parent_id: folder.parentId ?? null, depth, count: ctx.store.folderMeetingIds(folder.id).length }))
      output(ctx, data, data.map(f => `${'  '.repeat(f.depth)}${f.name} (${f.count})  ${f.id}`).join('\n') || 'No folders.')
      return
    }
  }
  const meeting = meetingRef(ctx, args[0]), notes = ctx.store.notes(meeting.id)
  switch (command) {
    case 'summary':
    case 'notes': {
      const text = cleanNotes(command === 'summary' ? notes.enhanced || '' : notes.mine)
      if (!text.trim()) throw new CliError(`This meeting has no ${command}.`, 3)
      output(ctx, { id: meeting.id, text }, text)
      return
    }
    case 'transcript': {
      const lines = transcriptLines(ctx, meeting.id, options)
      output(ctx, lines, transcriptText(lines) || 'No transcript in this range.')
      return
    }
    case 'export': {
      const markdown = toMarkdownFile(meeting, options['my-notes'] ? notes.mine : notes.enhanced ?? notes.mine, ctx.store.segments(meeting.id))
      if (typeof options.output === 'string') {
        try { writeFileSync(options.output, markdown, { flag: options.force ? 'w' : 'wx' }) }
        catch (error) { throw new CliError((error as NodeJS.ErrnoException).code === 'EEXIST' ? `File exists: ${options.output}. Use --force to replace it.` : `Cannot export to ${options.output}: ${(error as Error).message}`) }
        if (ctx.json) output(ctx, { id: meeting.id, file: options.output }, '')
        else ctx.err(`Exported to ${options.output}\n`)
      } else ctx.out(ctx.json ? JSON.stringify({ id: meeting.id, markdown }) + '\n' : markdown)
      return
    }
    case 'show': {
      const data = { ...meetingData(ctx, meeting, live), summary_text: cleanNotes(notes.enhanced || ''), ...(!notes.enhanced?.trim() || options.notes || options.all ? { notes: cleanNotes(notes.mine) } : {}), ...(options.transcript || options.all ? { transcript_lines: transcriptLines(ctx, meeting.id) } : {}) }
      const header = `${meetingHeader(ctx, data)}\n${cut(data.id, ctx.width)}\n${cut(data.link, ctx.width)}`
      const text = [!data.summary_text.trim() && !data.notes?.trim() ? 'No summary or notes for this meeting.' : '', data.summary_text, data.notes !== undefined ? `My notes\n${data.notes}` : '', data.transcript_lines ? `Transcript\n${transcriptText(data.transcript_lines)}` : ''].filter(Boolean).join('\n\n')
      ctx.out(ctx.json ? JSON.stringify(data) + '\n' : header + (text ? '\n\n' + wrap(text, ctx.width) : '') + '\n')
      return
    }
    default: throw new CliError(`Unknown read command: ${command}`, 2)
  }
}
