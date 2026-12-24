import { parseArgs, type ParseArgsOptionsConfig } from 'node:util'
import { wrap } from './format'
import { CliError } from './errors'

type Option = { type: 'string' | 'boolean'; short?: string; multiple?: boolean; argument?: string; description: string }
const flag = (description: string): Option => ({ type: 'boolean', description })
const value = (argument: string, description: string): Option => ({ type: 'string', argument, description })
export const globals: Record<string, Option> = {
  profile: value('dir', 'Use this profile folder instead of YOGURT_USER_DATA or the system default.'),
  json: flag('Print one JSON document.'), 'no-color': flag('Disable terminal colour.'),
  help: { ...flag('Show help.'), short: 'h' }, version: flag('Print the app version.'),
}
const filters = { folder: value('id or name', 'Include this folder and its descendants.'), person: value('name or email', 'Include meetings with this person.'), since: value('date', 'Start at YYYY-MM-DD or a relative date such as 7d or 2w.'), until: value('date', 'End on this date, inclusive for YYYY-MM-DD.'), limit: value('n', 'Maximum results: 20 meetings or 10 search passages by default.') }
const job = { model: value('spec', 'Choose a model from yogurt models.'), 'no-wait': flag('Return once queued; the job continues in Yogurt.') }
type Spec = { description: string; group: string; positional: string; min: number; max: number; alias?: string; options: Record<string, Option>; examples: string[] }
export const commandSpecs: Record<string, Spec> = {
  meetings: { description: 'List meetings newest first, with dates, length, transcript and summary details.', group: 'Read', positional: '', min: 0, max: 0, alias: 'ls', options: { ...filters, brief: flag('Print just the id, date, length and title on one line per meeting.'), query: value('words', 'Filter titles, notes, summaries and transcripts by words.'), all: flag('List all matching meetings, ignoring the limit.') }, examples: ['meetings --since 7d', 'ls --folder Work --all'] },
  folders: { description: 'Show the folder tree and meeting counts.', group: 'Read', positional: '', min: 0, max: 0, options: {}, examples: ['folders'] },
  show: { description: "Read a meeting with its date, length, transcript and summary details, then its summary or your notes.", group: 'Read', positional: '<meeting>', min: 1, max: 1, options: { notes: flag('Add your own notes.'), transcript: flag('Add the transcript.'), all: flag('Include every part.') }, examples: ['show latest --all'] },
  summary: { description: 'Read just the summary as Markdown.', group: 'Read', positional: '<meeting>', min: 1, max: 1, options: {}, examples: ['summary latest'] },
  notes: { description: 'Read just your own notes as Markdown.', group: 'Read', positional: '<meeting>', min: 1, max: 1, options: {}, examples: ['notes latest'] },
  transcript: { description: 'Read visible transcript lines with times and speakers.', group: 'Read', positional: '<meeting>', min: 1, max: 1, options: { from: value('mm:ss or h:mm:ss', 'Start at this recording offset.'), to: value('mm:ss or h:mm:ss', 'Stop at this recording offset.') }, examples: ['transcript latest --from 02:50'] },
  export: { description: 'Export the meeting as the app exports Markdown.', group: 'Read', positional: '<meeting>', min: 1, max: 1, options: { 'my-notes': flag('Export your notes instead of the summary.'), output: { ...value('file', 'Write to this file instead of stdout.'), short: 'o' }, force: flag('Allow replacing an existing output file.') }, examples: ['export latest -o meeting.md'] },
  search: { description: 'Find the passages that say something, by its words and by its meaning.', group: 'Search', positional: '<words or question...>', min: 1, max: Infinity, options: { ...filters, in: { ...value('transcript|summary|notes', 'Search this part; repeat to include several parts.'), multiple: true }, 'words-only': flag('Use the word index without loading a model.'), quick: flag('Use stored vectors without close reading the passages.'), full: flag('Print the whole passage instead of its best excerpt.') }, examples: ['search why is serving slower than hosted APIs', 'search storage bottleneck --words-only'] },
  status: { description: 'Show library, search readiness and desktop app state.', group: 'Read', positional: '', min: 0, max: 0, options: {}, examples: ['status --json'] },
  models: { description: 'List speech and notes models, installed and default.', group: 'Work in Yogurt (starts automatically)', positional: '', min: 0, max: 0, options: {}, examples: ['models'] },
  retranscribe: { description: 'Transcribe a saved meeting again with a chosen speech model.', group: 'Work in Yogurt (starts automatically)', positional: '<meeting>', min: 1, max: 1, options: { ...job, language: value('code|auto', 'Choose the speech language, or detect it automatically.') }, examples: ['retranscribe latest --model small --language en'] },
  summarize: { description: 'Write a summary again and print it when ready.', group: 'Work in Yogurt (starts automatically)', positional: '<meeting>', min: 1, max: 1, options: { ...job, instruction: value('text', 'Tell the notes model what to do differently.') }, examples: ['summarize latest --instruction "Focus on decisions"'] },
  ask: { description: 'Ask a question; the answer is written from your meetings, with its sources.', group: 'Work in Yogurt (starts automatically)', positional: '<question...>', min: 1, max: Infinity, options: { folder: filters.folder, meeting: { ...value('meeting', 'Restrict to this meeting; repeat for several.'), multiple: true } }, examples: ['ask what did we decide --meeting latest'] },
  help: { description: 'Show general help or help for one command.', group: 'Read', positional: '[command]', min: 0, max: 1, options: {}, examples: ['help search'] },
}
const parserOptions = (options: Record<string, Option>): ParseArgsOptionsConfig => Object.fromEntries(Object.entries(options).map(([key, option]) => [key, {
  type: option.type, ...(option.short ? { short: option.short } : {}), ...(option.multiple ? { multiple: true } : {}),
}]))
const canonical = (name: string) => Object.entries(commandSpecs).find(([key, spec]) => key === name || spec.alias === name)?.[0]
export const usage = (command?: string) => command && commandSpecs[command] ? `Usage: yogurt ${command} ${commandSpecs[command].positional} [options]`.replace(/ +/g, ' ') : 'Usage: yogurt <command> [options]'
export const usageError = (error: CliError, command?: string) => { error.message += `\n${usage(command)}\nUse yogurt help${command ? ' ' + command : ''} for details.`; return error }
export type Options = Record<string, string | boolean | string[] | undefined>
export type Arguments = { command: string; args: string[]; options: Options }
export function argumentsOf(argv: string[]): Arguments {
  let selected: string | undefined
  try {
    const first = parseArgs({ args: argv, options: parserOptions({ ...globals, ...Object.assign({}, ...Object.values(commandSpecs).map(s => s.options)) }), allowPositionals: true, strict: false })
    const command = canonical(first.positionals[0] || 'help')
    selected = command
    if (!command) throw new CliError(`Unknown command: ${first.positionals[0]}`, 2)
    const parsed = parseArgs({ args: argv, options: parserOptions({ ...globals, ...commandSpecs[command].options }), allowPositionals: true, strict: true })
    const args = parsed.positionals.slice(1)
    if (!parsed.values.help && !parsed.values.version) {
      const spec = commandSpecs[command]
      if (args.length < spec.min || args.length > spec.max || spec.min > 0 && !args.join(' ').trim()) throw new CliError(`Wrong arguments for ${command}.`, 2)
    }
    if (parsed.values.in && (parsed.values.in as string[]).some(k => !['transcript', 'summary', 'notes'].includes(k))) throw new CliError('--in takes transcript, summary or notes', 2)
    const options: Options = {}
    for (const [key, value] of Object.entries(parsed.values)) {
      if (Array.isArray(value)) {
        const strings = value.filter((entry): entry is string => typeof entry === 'string')
        if (strings.length !== value.length) throw new CliError(`Invalid values for --${key}`, 2)
        options[key] = strings
      } else options[key] = value
    }
    return { command, args, options }
  } catch (error) { throw usageError(error instanceof CliError ? error : new CliError((error as Error).message, 2), selected ?? argv.map(canonical).find(Boolean)) }
}
export function limitOf(value: unknown, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'string' || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) throw new CliError('--limit needs a positive whole number', 2)
  return Number(value)
}
export function dateOf(value: string, now: number, until = false): number {
  const relative = /^(\d+)(d|w)$/.exec(value)
  if (relative) {
    const result = now - Number(relative[1]) * (relative[2] === 'w' ? 7 : 1) * 86400000
    if (Number.isFinite(result) && Math.abs(result) <= 8640000000000000) return result
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [year, month, day] = value.split('-').map(Number)
    const date = new Date(year, month - 1, day)
    if (date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day) { if (until) date.setDate(date.getDate() + 1); return date.getTime() }
  }
  throw new CliError(`Invalid date: ${value}. Use YYYY-MM-DD, 7d or 2w.`, 2)
}
export function offsetOf(value: string): number {
  if (!/^\d+:\d{2}(?::\d{2})?$/.test(value)) throw new CliError(`Invalid offset: ${value}. Use mm:ss or h:mm:ss.`, 2)
  const parts = value.split(':').map(Number)
  if (parts.at(-1)! > 59 || parts.length === 3 && parts[1] > 59) throw new CliError(`Invalid offset: ${value}`, 2)
  const ms = parts.reduce((n, p) => n * 60 + p, 0) * 1000
  if (!Number.isSafeInteger(ms)) throw new CliError('Offset is too large', 2)
  return ms
}
/** Two columns: a padded name, and its description wrapped beside it (below it when the name is too long). */
function table(rows: Array<[string, string]>, width = 80): string {
  const pad = Math.min(28, Math.max(...rows.map(([name]) => name.length)) + 4)
  return rows.map(([name, description]) => {
    const lines = wrap(description, width - pad).split('\n')
    const first = name.length + 4 > pad ? `  ${name}\n${' '.repeat(pad)}` : `  ${name}`.padEnd(pad)
    return first + lines.join('\n' + ' '.repeat(pad))
  }).join('\n')
}
const optionRows = (options: Record<string, Option>): Array<[string, string]> =>
  Object.entries(options).map(([key, o]) => [`${o.short ? `-${o.short}, ` : ''}--${key}${o.argument ? ` <${o.argument}>` : ''}`, o.description])
const examples = (lines: string[]) => lines.map(e => `  yogurt ${e}`).join('\n')
const GROUPS = ['Read', 'Search', 'Work in Yogurt (starts automatically)'] as const
export function help(command?: string): string {
  const name = command ? canonical(command) : undefined
  if (command && !name) throw usageError(new CliError(`Unknown command: ${command}`, 2))
  if (name) {
    const spec = commandSpecs[name], own = optionRows(spec.options)
    return [`${usage(name)}\n\n${wrap(spec.description, 80)}`, ...(own.length ? [`Options:\n${table(own)}`] : []), `Global options:\n${table(optionRows(globals))}`,
      `Examples:\n${examples(spec.examples)}`].join('\n\n') + '\n'
  }
  const groups = GROUPS.map(group => `${group}:\n${table(Object.entries(commandSpecs).filter(([, s]) => s.group === group).map(([key, s]) => [`${key}${s.alias ? `, ${s.alias}` : ''}`, s.description]))}`)
  return [usage(), ...groups, wrap('A <meeting> is its full id, the first characters of its id (at least four, as shown in lists), or "latest".', 80),
    `Global options:\n${table(optionRows(globals))}`, `Examples:\n${examples(['meetings --since 7d', 'show latest', 'search what did we decide about the cluster budget', 'transcript latest --from 12:30'])}`,
    'yogurt help <command> shows a command\'s options.'].join('\n\n') + '\n'
}
