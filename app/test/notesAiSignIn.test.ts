import { describe, expect, it } from 'vitest'
import { signInCommand } from '../src/main/notesAi/signIn'

// How "Open Claude Code to sign in" starts a terminal on each system. Only the command is built here: tests never open one.
describe('opening Claude Code or Codex in a terminal to sign in', () => {
  it('a Mac: Terminal runs a small script that starts it', () => {
    expect(signInCommand({ platform: 'darwin', kind: 'codex', file: '/Users/a/.local/bin/codex', dir: '/tmp/x' })).toEqual({
      file: 'open', args: ['-a', 'Terminal', '/tmp/x/sign-in.command'], script: "#!/bin/sh\nexec '/Users/a/.local/bin/codex' login\n" })
    // Claude Code asks to sign in when it starts
    expect(signInCommand({ platform: 'darwin', kind: 'claude', file: "/Users/o'b/claude", dir: '/tmp/x' })).toMatchObject({ script: "#!/bin/sh\nexec '/Users/o'\\''b/claude'\n" })
  })

  it('Windows: a new command window', () => {
    expect(signInCommand({ platform: 'win32', kind: 'codex', file: 'C:\\Users\\a\\AppData\\Roaming\\npm\\codex.cmd', dir: 'C:\\t', comSpec: 'C:\\Windows\\system32\\cmd.exe' })).toEqual({
      file: 'C:\\Windows\\system32\\cmd.exe', args: ['/d', '/s', '/c', 'start "" cmd /k ""C:\\Users\\a\\AppData\\Roaming\\npm\\codex.cmd" login"'], windowsVerbatimArguments: true })
  })

  it('Linux: the system’s terminal when there is one, else the command to run', () => {
    expect(signInCommand({ platform: 'linux', kind: 'codex', file: '/usr/bin/codex', dir: '/tmp/x', terminal: '/usr/bin/x-terminal-emulator' })).toEqual({
      file: '/usr/bin/x-terminal-emulator', args: ['-e', '/usr/bin/codex', 'login'] })
    expect(signInCommand({ platform: 'linux', kind: 'codex', file: '/usr/bin/codex', dir: '/tmp/x' })).toEqual({ manual: 'codex login' })
    expect(signInCommand({ platform: 'linux', kind: 'claude', file: '/usr/bin/claude', dir: '/tmp/x' })).toEqual({ manual: 'claude' })
  })
})
