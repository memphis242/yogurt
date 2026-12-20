import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openFromCorner } from './cornerNavigation'

// Settings → Models → AI model, with stand-ins only: a fake `claude` command on the PATH and a fake Ollama on
// 127.0.0.1. Test mode never looks in the home folder, so the real Claude Code or Codex is never found or run.
const main = join(import.meta.dirname, '../out/main/index.js')
const SUMMARY = '## Launch\\n- Written by the stand-in AI.'

function fakeClaude() {
  const bin = mkdtempSync(join(tmpdir(), 'yogurt-e2e-bin-'))
  writeFileSync(join(bin, 'claude'), `#!/bin/sh
cat > /dev/null
if [ -f "$(dirname "$0")/signed-out" ]; then
  printf '%s\\n' '{"type":"result","subtype":"success","is_error":true,"result":"Not logged in · Please run /login"}'
  exit 1
fi
printf '%s\\n' '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${SUMMARY}"}}}'
printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"done"}'
`)
  chmodSync(join(bin, 'claude'), 0o755)
  return bin
}

async function fakeOllama(): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'llama3.2' }, { id: 'nomic-embed-text' }] })); return }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'OK' } }] })}\n\ndata: [DONE]\n\n`)
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` }
}

const fake = <T>(app: ElectronApplication, fn: string, arg?: unknown): Promise<T> =>
  app.evaluate((_e, [fn, arg]) => (globalThis as unknown as Record<string, Record<string, (a?: unknown) => unknown>>).__fake__[fn as string](arg), [fn, arg] as const) as Promise<T>
const notesModels = (page: Page) => page.evaluate(async () => (await window.yogurt.models.list()).models.filter((m) => m.purpose === 'Writes summaries and answers questions.').length)
const pick = async (page: Page, testId: string, name: string) => {
  await page.getByTestId(testId).click()
  await page.getByRole('option', { name, exact: true }).click()
}

const notesBackups = (page: Page) => page.evaluate(async () => (await window.yogurt.models.list()).models.filter((m) => m.backup).length)

test('another AI for notes: only what is here is offered, tested before it is used, local models kept or deleted as asked, and the local model comes back', async () => {
  const bin = fakeClaude(), ollama = await fakeOllama()
  const userData = mkdtempSync(join(tmpdir(), 'yogurt-e2e-'))
  const app = await electron.launch({ args: [main], env: { ...process.env, YOGURT_FAKE: '1', YOGURT_BACKGROUND: '1', YOGURT_USER_DATA: userData, PATH: `${bin}:/usr/bin:/bin`, YOGURT_FAKE_OLLAMA: ollama.url } })
  try {
    const page = await app.firstWindow()
    await expect(page.getByTestId('home')).toBeVisible()
    await expect.poll(() => notesModels(page), { timeout: 30_000 }).toBeGreaterThan(0)
    await openFromCorner(page, 'settings-open', 'models')
    const ai = page.getByTestId('settings-notes-ai')
    await expect(ai.getByTestId('notes-ai-choice')).toHaveText('Local model on this Mac')
    await expect(ai.getByTestId('notes-ai-about')).toHaveText('Runs on this Mac. Nothing leaves it.')
    // nothing leaves the computer: no privacy line
    await expect(ai.getByTestId('notes-ai-privacy')).toHaveCount(0)

    // what is found here, and nothing about what isn't (no ChatGPT, no LM Studio)
    await ai.getByTestId('notes-ai-choice').click()
    await expect(page.getByRole('option')).toHaveText(['Local model on this Mac', 'Claude', 'Ollama', 'OpenAI-compatible server'])
    await page.keyboard.press('Escape')

    // Claude Code not signed in: one banner says so, with the way to sign in and Try again in it; the old choice kept and nothing removed
    writeFileSync(join(bin, 'signed-out'), '')
    await pick(page, 'notes-ai-choice', 'Claude')
    await expect(ai.getByTestId('notes-ai-about')).toHaveText('Uses the Claude Code app on this Mac with your Claude account. Yogurt never sees your sign-in.')
    await expect(ai.getByTestId('notes-ai-privacy')).toHaveText('Meeting transcripts, summaries and questions go through Claude to Anthropic.')
    await expect(ai.getByTestId('notes-ai-use')).toHaveText('Switch to Claude')
    await ai.getByTestId('notes-ai-use').click()
    const banner = ai.getByTestId('notes-ai-error')
    await expect(banner.getByTestId('notes-ai-error-text')).toHaveText('Claude Code isn’t signed in. Sign in to Claude Code, then try again.')
    // test mode never opens a terminal
    await banner.getByTestId('notes-ai-sign-in').click()
    await expect(banner.getByTestId('notes-ai-sign-in')).toHaveText('Open Claude Code')
    await expect(banner.getByTestId('notes-ai-retry')).toBeVisible()
    expect(await page.evaluate(() => window.yogurt.notesAi.state().then((s) => s.current.kind))).toBe('local')
    expect(await notesModels(page)).toBeGreaterThan(0)

    // signed in: Try again checks it, it's in use, and the local models stay as a backup when kept
    rmSync(join(bin, 'signed-out'))
    await ai.getByTestId('notes-ai-retry').click()
    await expect(ai.getByTestId('notes-ai-said')).toHaveText('Using Claude')
    // asked once, in its own banner below the AI model (not in its row): keep the local models as a backup, or free the space
    const backup = page.getByTestId('notes-ai-backup')
    await expect(ai.locator('.settings-group').getByTestId('notes-ai-backup')).toHaveCount(0)
    await expect(backup.getByTestId('notes-ai-backup-text')).toContainText('Yogurt uses them when Claude can’t be reached.')
    await backup.getByTestId('notes-ai-keep').click()
    await expect(backup).toHaveCount(0)
    await expect(ai.getByTestId('notes-ai-use')).toHaveCount(0)
    await expect.poll(() => notesBackups(page)).toBeGreaterThan(0)
    await expect(page.getByTestId('settings-models')).toContainText('Backup')

    // Claude can't be reached: the backup writes the note, and says so
    const id = await fake<string>(app, 'bigMeeting', 4)
    writeFileSync(join(bin, 'signed-out'), '')
    await page.evaluate((id) => window.yogurt.notes.writeAgain(id), id)
    await expect.poll(() => page.evaluate((id) => window.yogurt.notes.get(id).then((n) => n.fallback ?? ''), id), { timeout: 20_000 }).toBe('Written on this Mac because Claude couldn’t be reached.')
    // reached again: a summary from it, with no such line
    rmSync(join(bin, 'signed-out'))
    await page.evaluate((id) => window.yogurt.notes.writeAgain(id), id)
    await expect.poll(() => page.evaluate((id) => window.yogurt.notes.get(id).then((n) => n.enhanced ?? ''), id), { timeout: 20_000 }).toContain('Written by the stand-in AI.')
    expect(await page.evaluate((id) => window.yogurt.notes.get(id).then((n) => n.fallback), id)).toBeUndefined()

    // Ollama, with its own models (none that only embed); it stays here, so no privacy line. Deleting the local models
    await pick(page, 'notes-ai-choice', 'Ollama')
    await expect(ai.getByTestId('notes-ai-model')).toHaveText('llama3.2')
    await expect(ai.getByTestId('notes-ai-privacy')).toHaveCount(0)
    await ai.getByTestId('notes-ai-use').click()
    await expect(ai.getByTestId('notes-ai-said')).toHaveText('Using Ollama')
    await page.getByTestId('notes-ai-backup').getByTestId('notes-ai-delete').click()
    await expect(page.getByTestId('notes-ai-backup')).toHaveCount(0)
    await expect(ai.getByTestId('notes-ai-freed')).toContainText('Freed')
    await expect.poll(() => notesModels(page)).toBe(0)
    expect(readdirSync(join(userData, 'models', 'asr')).length).toBeGreaterThan(0)

    // Ollama stopped: Settings says so, never silently
    ollama.server.closeAllConnections(); await new Promise<void>((r) => ollama.server.close(() => r()))
    await page.getByTestId('settings-nav-storage').click()
    await page.getByTestId('settings-nav-models').click()
    await expect(page.getByTestId('notes-ai-problem')).toHaveText('Yogurt couldn’t reach Ollama. Check that it’s running.')

    // back to the local model: before anything downloads, it says what will, and how much
    await pick(page, 'notes-ai-choice', 'Local model on this Mac')
    await expect(page.getByTestId('notes-ai-downloads')).toHaveText(/^Switching downloads .+ \(\d.* GB\) to this Mac\./)
    await expect(page.getByTestId('notes-ai-use')).toHaveText('Download and switch')
    // the models list says what isn't here, and one downloads on its own, kept as a backup, without switching
    const missing = page.getByTestId('settings-models-missing')
    await expect(missing).toContainText('Not on this Mac')
    await missing.getByTestId('model-download').first().click()
    await expect(missing).toHaveCount(0, { timeout: 30_000 })
    await expect.poll(() => notesModels(page), { timeout: 30_000 }).toBeGreaterThan(0)
    expect(await page.evaluate(() => window.yogurt.notesAi.state().then((s) => s.current.kind))).toBe('ollama')
    // now switching back needs no download
    await pick(page, 'notes-ai-choice', 'Ollama')
    await pick(page, 'notes-ai-choice', 'Local model on this Mac')
    await expect(page.getByTestId('notes-ai-downloads')).toHaveCount(0)
    await expect(page.getByTestId('notes-ai-use')).toHaveText('Switch to local model')
    await page.getByTestId('notes-ai-use').click()
    await expect(page.getByTestId('notes-ai-use')).toHaveCount(0)
  } finally {
    await app.close()
    ollama.server.close()
  }
})
