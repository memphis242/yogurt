import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { cliLlm } from '../src/main/notesAi/cli'
import { NotesAiError } from '../src/main/notesAi/error'

// Stand-ins for the claude and codex commands: never the real ones, which would use the person's account.
// Each writes down how it was run, then answers the way the real one does.
const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })))
function fake(name: string, body: string) {
  const dir = mkdtempSync(join(tmpdir(), 'yogurt-cli-'))
  dirs.push(dir)
  const file = join(dir, name)
  writeFileSync(file, `#!/usr/bin/env node
const fs = require('node:fs')
let input = ''
process.stdin.on('data', (c) => { input += c })
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(join(dir, 'ran.json'))}, JSON.stringify({ args: process.argv.slice(2), input, cwd: process.cwd(), path: process.env.PATH }))
  ${body}
})
`)
  chmodSync(file, 0o755)
  const ran = () => JSON.parse(readFileSync(join(dir, 'ran.json'), 'utf8')) as { args: string[]; input: string; cwd: string; path: string }
  return { file, dir, ran }
}
const line = (o: object) => `process.stdout.write(${JSON.stringify(JSON.stringify(o) + '\n')});`
const delta = (text: string) => line({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } })
const plain = async (p: Promise<unknown>) => { const e = await p.catch((x) => x); expect(e).toBeInstanceOf(NotesAiError); return (e as Error).message }

describe.skipIf(process.platform === 'win32')('a command-line AI', () => {
  it('Claude Code: the prompt on stdin, print mode with no tools, the answer streamed as it is written', async () => {
    const { file, dir, ran } = fake('claude', [
      line({ type: 'system', subtype: 'init' }),
      line({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } } }),
      delta('We ship '), delta('Tuesday.'),
      line({ type: 'result', subtype: 'success', is_error: false, result: 'We ship Tuesday.' }),
    ].join('\n'))
    const tokens: string[] = []
    expect(await cliLlm({ kind: 'claude', file }).chat('Notes?', (t) => tokens.push(t), { before: ['Earlier?', 'Yes.'] })).toBe('We ship Tuesday.')
    expect(tokens).toEqual(['We ship ', 'Tuesday.'])
    const r = ran()
    expect(r.args).toEqual(expect.arrayContaining(['-p', '--output-format', 'stream-json', '--include-partial-messages', '--tools', '', '--strict-mcp-config', '--no-session-persistence']))
    // the earlier turn goes first, then the question
    expect(r.input.indexOf('Earlier?')).toBeLessThan(r.input.indexOf('Yes.'))
    expect(r.input.endsWith('Notes?')).toBe(true)
    // run from an empty folder of its own, which is gone after
    expect(r.cwd).not.toBe(process.cwd())
    expect(existsSync(r.cwd)).toBe(false)
    // its own folder comes first on the path, so a node or bun it was installed with is found from a Mac app
    expect(r.path.split(':')[0]).toBe(dir)
  })

  it('Claude Code not signed in says so in plain words', async () => {
    const { file } = fake('claude', `${line({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' })} process.exit(1)`)
    expect(await plain(cliLlm({ kind: 'claude', file }).chat('hi', () => {}))).toBe('Claude Code isn’t signed in. Sign in to Claude Code, then try again.')
  })

  it('another failure shows what the command said', async () => {
    const { file } = fake('claude', `process.stderr.write('Error: rate limited, try later\\n'); process.exit(2)`)
    expect(await plain(cliLlm({ kind: 'claude', file }).chat('hi', () => {}))).toBe('Claude Code couldn’t answer: Error: rate limited, try later')
  })

  it('Codex: exec with the prompt on stdin, nothing written or run, the last message read back', async () => {
    const { file, ran } = fake('codex', `
      const args = process.argv.slice(2)
      fs.writeFileSync(args[args.indexOf('-o') + 1], 'We ship Tuesday.')
      process.stderr.write('codex is thinking\\n')`)
    const tokens: string[] = []
    expect(await cliLlm({ kind: 'codex', file }).chat('Notes?', (t) => tokens.push(t))).toBe('We ship Tuesday.')
    expect(tokens).toEqual(['We ship Tuesday.'])
    const r = ran()
    expect(r.args.slice(0, 1)).toEqual(['exec'])
    expect(r.args).toEqual(expect.arrayContaining(['--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only', '--disable', 'shell_tool', '-']))
    expect(r.input).toBe('Notes?')
  })

  it('Codex not signed in says so', async () => {
    const { file } = fake('codex', `process.stderr.write('Error: 401 Unauthorized: not logged in. Run codex login\\n'); process.exit(1)`)
    expect(await plain(cliLlm({ kind: 'codex', file }).chat('hi', () => {}))).toBe('Codex isn’t signed in. Sign in to Codex, then try again.')
  })

  it('one that takes too long is stopped, with a plain reason', async () => {
    const { file } = fake('claude', `setTimeout(() => {}, 60_000)`)
    expect(await plain(cliLlm({ kind: 'claude', file, timeoutMs: 300 }).chat('hi', () => {}))).toBe('Claude Code took too long to answer.')
  })

  it('a stop ends it quietly with what was written so far', async () => {
    const ac = new AbortController()
    const { file } = fake('claude', `${delta('Half ')} setTimeout(() => {}, 60_000)`)
    expect(await cliLlm({ kind: 'claude', file, signal: ac.signal }).chat('hi', () => ac.abort())).toBe('Half ')
  })

  it('one that was uninstalled says so', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yogurt-cli-')); dirs.push(dir)
    expect(await plain(cliLlm({ kind: 'codex', file: join(dir, 'codex') }).chat('hi', () => {}))).toBe('Codex isn’t on this computer anymore.')
  })

  it('leaves no folders behind', async () => {
    const before = readdirSync(tmpdir()).filter((f) => f.startsWith('yogurt-ai-')).length
    const { file } = fake('codex', `const a = process.argv.slice(2); fs.writeFileSync(a[a.indexOf('-o') + 1], 'ok')`)
    await cliLlm({ kind: 'codex', file }).chat('hi', () => {})
    expect(readdirSync(tmpdir()).filter((f) => f.startsWith('yogurt-ai-')).length).toBe(before)
  })
})
