import { AppClient } from './appClient'
import { startAndConnect } from './appStart'
import { embeddingKey, embeddingPath } from './embedder'
import { allMeetings, folderRef, meetingRef } from './meetings'
import { output, type Context } from './context'
import type { Arguments } from './args'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { localDate, offset, streamWords } from './format'
import { CliError } from './errors'
import type { CliMethods } from '../shared/cliProtocol'
import type { TranscriptionState } from '../shared/transcription'

/** what a waiting terminal is told, for each state the app reports */
const TRANSCRIBING: Record<TranscriptionState, string> = {
  manual: 'Waiting to be started in Yogurt', preparing: 'Preparing the recording', queued: 'Waiting for its turn', transcribing: 'Transcribing',
  'waiting-model': 'Waiting for the speech model', 'waiting-recording': 'Waiting for the recording going on to end', stopped: 'Stopped', error: 'Failed', done: 'Done',
}
const WRITING: Record<Extract<CliMethods['summarize']['event'], { type: 'state' }>['state'], string> = { waiting: 'Waiting for its turn', loading: 'Loading the model', writing: 'Writing the summary' }
const size = (bytes: number) => bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`

export async function statusCommand(ctx: Context): Promise<void> {
  const meetings = allMeetings(ctx), key = embeddingKey()
  const indexed = ctx.store.db.prepare('SELECT count(DISTINCT c.meeting_id) AS n FROM library_chunks c JOIN meetings m ON m.id = c.meeting_id WHERE m.trashed_at IS NULL').get()!
  const vectorMeetings = new Set(ctx.library.vectors(key).map(v => v.meetingId))
  let desktop: { running: boolean; quiet: boolean; version?: string; pid?: number; reason?: string }
  let client: AppClient | undefined
  try { client = await AppClient.connect(ctx.profile, { signal: ctx.signal }); desktop = { running: true, quiet: client.hello.quiet === true, version: client.hello.version, pid: client.hello.pid } }
  catch (error) { desktop = { running: false, quiet: false, reason: (error as Error).message } }
  finally { client?.close() }
  const data = { profile: ctx.profile, library: join(ctx.profile, 'yogurt.db'), meetings: meetings.length, search: { with_chunks: Number(indexed.n), with_vectors: vectorMeetings.size, model: key, model_file: embeddingPath(ctx.models), model_present: existsSync(embeddingPath(ctx.models)) }, desktop }
  output(ctx, data, `Profile: ${data.profile}\nLibrary: ${data.library}\nMeetings: ${data.meetings}\nMeaning search: ${data.search.with_chunks} with chunks, ${data.search.with_vectors} with vectors\nEmbedding model: ${data.search.model_present ? 'present' : 'missing'} (${data.search.model_file})\nYogurt: ${desktop.running ? desktop.quiet ? 'running without a window; stops by itself when idle' : `open (${desktop.version})` : 'not running; job commands start it automatically'}`)
}
export async function appCommand(ctx: Context, parsed: Arguments): Promise<void> {
  const { command, options, args } = parsed
  const id = command === 'summarize' || command === 'retranscribe' ? meetingRef(ctx, args[0]).id : undefined
  const folder = options.folder ? folderRef(ctx, String(options.folder)) : undefined
  const meetings = (options.meeting as string[] | undefined)?.map(ref => meetingRef(ctx, ref).id)
  if (options.language && !/^(auto|[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)$/.test(String(options.language))) throw new CliError('--language needs a language code or auto', 2)
  const client = await startAndConnect({ profile: ctx.profile, signal: ctx.signal, notice: ctx.err })
  let progressShown = false
  const progress = (text: string) => { ctx.err(ctx.tty ? `\r\x1b[2K${text}` : text + '\n'); progressShown = true }
  try {
    switch (command) {
      case 'models': {
        const data = await client.request('models', {})
        const row = (id: string, name: string, m: { installed: boolean; bytes?: number; default?: true; remote?: true; unavailable?: string }) =>
          `${id}\n  ${[name, m.installed ? m.remote ? 'set up on this computer' : 'on this computer' : m.bytes ? `not downloaded (${size(m.bytes)})` : 'not found', ...(m.default ? ['used by default'] : []),
            ...(m.remote ? ['meeting text leaves this computer'] : []), ...(m.unavailable ? [m.unavailable] : [])].join(' · ')}`
        output(ctx, data, `Speech models (retranscribe --model)\n${data.speech.map(m => row(m.id, m.name, m)).join('\n')}\n\nNotes models (summarize --model)\n${data.notes.map(m => row(m.spec, m.name, m)).join('\n')}`)
        return
      }
      case 'retranscribe': {
        // the desktop app matches the model: an id, or an unmistakable part of an id or a name
        const model = typeof options.model === 'string' ? options.model : undefined
        const data = await client.request('retranscribe', { id: id!, model, language: typeof options.language === 'string' ? options.language : undefined, wait: !options['no-wait'] }, event => {
          switch (event.type) { case 'download': progress(`Downloading ${event.model}: ${Math.round(event.fraction * 100)}%`); break; case 'state': progress(TRANSCRIBING[event.state]); break; case 'progress': progress(`Transcribing ${offset(event.ms)} / ${offset(event.ofMs)}`) }
        })
        if (progressShown && ctx.tty) ctx.err('\n')
        if (data.state === 'error' || data.state === 'stopped') throw new CliError(`Transcription ${data.state}.`, data.state === 'stopped' ? 5 : 1)
        output(ctx, data, `Transcription ${data.state} (${data.model})${data.lines !== undefined ? `: ${data.lines} lines` : ''}`)
        return
      }
      case 'summarize': {
        const data = await client.request('summarize', { id: id!, model: typeof options.model === 'string' ? options.model : undefined, instruction: typeof options.instruction === 'string' ? options.instruction : undefined, wait: !options['no-wait'] }, event => { if (event.type === 'state') progress(WRITING[event.state]) })
        if (progressShown && ctx.tty) ctx.err('\n')
        if (data.state === 'error' || data.state === 'stopped') throw new CliError(`Summary ${data.state}.`, data.state === 'stopped' ? 5 : 1)
        output(ctx, data, data.summary ?? `Summary ${data.state} (${data.model})`)
        return
      }
      case 'ask': {
        let streamed = ''
        const stream = streamWords(ctx.out, ctx.width)
        const data = await client.request('ask', { question: args.join(' '), folder, meetings }, event => { if (!ctx.json) { streamed += event.text; stream.push(event.text) } })
        if (ctx.json) output(ctx, data, '')
        else {
          if (!streamed) stream.push(data.answer)
          stream.end()
          ctx.out(data.sources.length ? '\n\n' : '\n')
          if (data.sources.length) output(ctx, data, data.sources.map(s => `[${s.n}] ${s.meetingId.slice(0, 8)} · ${s.title}\n${localDate(s.startedAt)}${s.atMs !== null ? ` · ${offset(s.atMs)}` : ''}`).join('\n\n'))
        }
        return
      }
      default: throw new CliError(`Unknown app command: ${command}`, 2)
    }
  } catch (error) {
    if (ctx.signal?.aborted && ['summarize', 'retranscribe'].includes(command)) ctx.err('\nThe job goes on in Yogurt.\n')
    throw error
  } finally { client.close() }
}
