import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, posix, win32 } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { cliPlaces, detectNotesAi, findCli } from '../src/main/notesAi/detect'

describe('finding Claude Code and Codex from an app', () => {
  it('looks on the PATH first, then where installers put them: a Mac app’s PATH is only the system folders', () => {
    const places = cliPlaces({ platform: 'darwin', home: '/Users/a', env: { PATH: '/usr/bin:/bin' }, nodeVersions: ['v22.1.0'] })
    expect(places.slice(0, 2)).toEqual(['/usr/bin', '/bin'])
    for (const p of ['/Users/a/.local/bin', '/Users/a/.claude/local', '/opt/homebrew/bin', '/usr/local/bin', '/Users/a/.npm-global/bin', '/Users/a/.volta/bin', '/Users/a/.bun/bin', '/Users/a/.nvm/versions/node/v22.1.0/bin'])
      expect(places).toContain(p)
  })

  it('Windows: npm’s folder in AppData, the native installer’s, and .exe or .cmd', () => {
    const env = { Path: 'C:\\Windows\\system32', APPDATA: 'C:\\Users\\a\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }
    const places = cliPlaces({ platform: 'win32', home: 'C:\\Users\\a', env })
    expect(places[0]).toBe('C:\\Windows\\system32')
    expect(places).toContain('C:\\Users\\a\\AppData\\Roaming\\npm')
    expect(places).toContain('C:\\Users\\a\\.local\\bin')
    const npm = win32.join('C:\\Users\\a\\AppData\\Roaming\\npm', 'codex.cmd')
    expect(findCli('codex', { platform: 'win32', home: 'C:\\Users\\a', env, exists: (p) => p === npm })).toBe(npm)
  })

  it('finds the first one there is, and nothing when neither is installed', () => {
    const want = posix.join('/Users/a/.local/bin', 'claude')
    const o = { platform: 'darwin' as const, home: '/Users/a', env: { PATH: '/usr/bin' }, nodeVersions: [] }
    expect(findCli('claude', { ...o, exists: (p) => p === want })).toBe(want)
    expect(findCli('codex', { ...o, exists: () => false })).toBeUndefined()
  })

  it('test mode looks only on the PATH it was given, never in the home folder', () => {
    expect(cliPlaces({ platform: 'darwin', home: '/Users/a', env: { PATH: '/fake/bin' }, common: false })).toEqual(['/fake/bin'])
  })
})

const servers: Server[] = []
afterEach(() => servers.splice(0).forEach((s) => s.close()))
async function models(ids: string[]) {
  const s = createServer((_q, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: ids.map((id) => ({ id })) })) })
  servers.push(s)
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}/v1`
}

describe('what this computer offers', () => {
  it('Ollama or LM Studio only while running, with their models; the commands only when installed', async () => {
    const ollama = await models(['qwen3:8b'])
    const stopped = await models([]); servers.pop()!.close()
    const found = await detectNotesAi({ cli: (name) => (name === 'claude' ? join('/x', 'claude') : undefined), servers: { ollama, lmstudio: stopped } })
    expect(found).toEqual({ claude: join('/x', 'claude'), ollama: ['qwen3:8b'] })
  })
})
