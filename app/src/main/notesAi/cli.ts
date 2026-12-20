import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import type { Llm } from '../notes/enhance'
import { notesAiFailed } from './error'
import { notesAiTool } from '../../shared/notesAi'
import { cliPlaces } from './detect'

/**
 * Claude Code or Codex writes the notes: run once per answer, non-interactively, with the prompt on stdin, from an
 * empty folder of its own, with no tools (nothing read, written or run), and stopped after a while. Claude Code
 * streams its answer; Codex gives it at the end.
 */

/** a long meeting's notes take a minute or two; this is far past that */
const TIMEOUT_MS = 10 * 60_000

/** what the notes need, and nothing about coding */
const SYSTEM = 'You help a person with their meeting notes. Do exactly what each request asks, and answer with only the text it asks for.'

/** Claude Code: print mode, its answer streamed as JSON lines, no tools, MCP servers, hooks or saved session */
const claudeArgs = (dir: string) => ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
  '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--settings', join(dir, 'settings.json'), '--system-prompt', SYSTEM]
/** Codex: exec in a read-only sandbox without its shell, outside any repository, the last message written to a file */
const codexArgs = (dir: string) => ['exec', '--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only', '--disable', 'shell_tool',
  '--color', 'never', '-C', dir, '-o', join(dir, 'answer.txt'), '-']

/** earlier turns this answer follows on from, then the request: one text, as these commands take one prompt */
function promptWith(prompt: string, before: string[] = []): string {
  if (!before.length) return prompt
  const turns = before.map((text, i) => (i % 2 ? `<your_answer>\n${text}\n</your_answer>` : `<earlier_request>\n${text}\n</earlier_request>`))
  return `${turns.join('\n\n')}\n\n${prompt}`
}

/** a command installed by npm starts with `node` (or bun): from a Mac app's short PATH, its own folder and the usual places find it */
const pathFor = (file: string) => [dirname(file), ...cliPlaces({ platform: process.platform, env: process.env, home: homedir() })].join(delimiter)

/** Windows runs an npm .cmd through cmd.exe; every argument here is fixed text or a temp path, quoted */
function command(file: string, args: string[]): [string, string[], { windowsVerbatimArguments?: boolean }] {
  if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(file)) return [file, args, {}]
  return [process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `"${[file, ...args].map((a) => `"${a}"`).join(' ')}"`], { windowsVerbatimArguments: true }]
}

const SIGNED_OUT = /not (logged|signed) in|\/login|\blogin\b|unauthori[sz]ed|\b401\b|invalid api key|authenticat/i

export function cliLlm(o: { kind: 'claude' | 'codex'; file: string; signal?: AbortSignal; timeoutMs?: number }): Pick<Llm, 'chat'> {
  const name = notesAiTool({ kind: o.kind })
  return {
    chat: (prompt, onToken, opts) => new Promise<string>((resolve, reject) => {
      if (!existsSync(o.file)) { reject(notesAiFailed.gone(name)); return }
      const dir = mkdtempSync(join(tmpdir(), 'yogurt-ai-'))
      // the person's own hooks (sounds, notifications…) never run for a note
      if (o.kind === 'claude') writeFileSync(join(dir, 'settings.json'), JSON.stringify({ disableAllHooks: true }))
      const [file, args, extra] = command(o.file, o.kind === 'claude' ? claudeArgs(dir) : codexArgs(dir))
      const child = spawn(file, args, { cwd: dir, env: { ...process.env, PATH: pathFor(o.file) }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, ...extra })
      let text = '', result: { error: boolean; text: string } | undefined, out = '', err = '', done = false
      const finish = (e?: Error) => {
        if (done) return
        done = true
        clearTimeout(timer)
        o.signal?.removeEventListener('abort', stop)
        if (child.exitCode === null) child.kill()
        rmSync(dir, { recursive: true, force: true })
        if (e) reject(e); else resolve(text)
      }
      // stopped by the job: what was written stands, as with this computer's model
      const stop = () => finish()
      o.signal?.addEventListener('abort', stop, { once: true })
      const timer = setTimeout(() => finish(notesAiFailed.slow(name)), o.timeoutMs ?? TIMEOUT_MS)
      // Claude Code: one JSON event a line; the answer comes in text deltas, then a result that says if it failed
      child.stdout.on('data', (chunk: Buffer) => {
        if (o.kind !== 'claude') return
        out += chunk.toString()
        const lines = out.split('\n')
        out = lines.pop() ?? ''
        for (const line of lines) {
          let e
          try { e = JSON.parse(line) } catch { continue }
          const delta = e.type === 'stream_event' && e.event?.type === 'content_block_delta' ? e.event.delta : undefined
          if (delta?.type === 'text_delta' && delta.text && !done) { text += delta.text; onToken(delta.text) }
          if (e.type === 'result') result = { error: !!e.is_error, text: String(e.result ?? '') }
        }
      })
      child.stderr.on('data', (chunk: Buffer) => { err = (err + chunk.toString()).slice(-4000) })
      child.on('error', (e: NodeJS.ErrnoException) => finish(e.code === 'ENOENT' ? notesAiFailed.gone(name) : notesAiFailed.answer(name, e.message)))
      child.on('close', (code) => {
        if (done) return
        if (o.kind === 'codex' && code === 0) {
          try { text = readFileSync(join(dir, 'answer.txt'), 'utf8') } catch { /* nothing written: an empty answer */ }
          if (text) onToken(text)
          finish(); return
        }
        if (o.kind === 'claude' && code === 0 && result && !result.error) { if (!text) { text = result.text; if (text) onToken(text) } finish(); return }
        // the command's own words: Claude Code's result, else the last thing it printed
        const said = (result?.error ? result.text : '') || err.trim().split('\n').filter(Boolean).at(-1) || `exit ${code}`
        finish(SIGNED_OUT.test(`${said}\n${err}`) ? notesAiFailed.signedOut(name, o.kind) : notesAiFailed.answer(name, said))
      })
      child.stdin.on('error', () => { /* it quit before reading: its exit says why */ })
      child.stdin.end(promptWith(prompt, opts?.before))
    }),
  }
}
