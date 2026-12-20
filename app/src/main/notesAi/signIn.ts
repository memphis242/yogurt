import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, posix } from 'node:path'

/**
 * "Open Claude Code to sign in": a terminal window running Claude Code (it asks to sign in when it starts) or
 * `codex login`. Yogurt never sees the sign-in. Linux without a terminal it knows gets the command to run instead.
 */
type Command = { file: string; args: string[]; script?: string; windowsVerbatimArguments?: boolean } | { manual: string }

const shellQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`

export function signInCommand(o: { platform: NodeJS.Platform; kind: 'claude' | 'codex'; file: string; dir: string; terminal?: string; comSpec?: string }): Command {
  const args = o.kind === 'codex' ? ['login'] : []
  if (o.platform === 'darwin') return { file: 'open', args: ['-a', 'Terminal', posix.join(o.dir, 'sign-in.command')], script: `#!/bin/sh\nexec ${[shellQuote(o.file), ...args].join(' ')}\n` }
  if (o.platform === 'win32') return { file: o.comSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', `start "" cmd /k ""${o.file}"${args.map((a) => ` ${a}`).join('')}"`], windowsVerbatimArguments: true }
  if (o.terminal) return { file: o.terminal, args: ['-e', o.file, ...args] }
  return { manual: [basename(o.file), ...args].join(' ') }
}

/** opens it; returns the command to run by hand when there is no terminal to open */
export function openSignIn(kind: 'claude' | 'codex', file: string): string | undefined {
  const terminal = ['/usr/bin/x-terminal-emulator', '/usr/local/bin/x-terminal-emulator'].find((p) => existsSync(p))
  const dir = mkdtempSync(join(tmpdir(), 'yogurt-sign-in-'))
  const c = signInCommand({ platform: process.platform, kind, file, dir, terminal, comSpec: process.env.ComSpec })
  if ('manual' in c) return c.manual
  if (c.script) { writeFileSync(c.args.at(-1)!, c.script); chmodSync(c.args.at(-1)!, 0o755) }
  spawn(c.file, c.args, { detached: true, stdio: 'ignore', windowsVerbatimArguments: c.windowsVerbatimArguments }).on('error', (e) => console.warn('NOTES', 'could not open a terminal to sign in', e)).unref()
  return undefined
}
