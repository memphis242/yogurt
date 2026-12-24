import { _electron as electron, expect, test } from '@playwright/test'
import { execFile } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const main = join(import.meta.dirname, '../out/main/index.js')
const bin = join(import.meta.dirname, '../bin/yogurt.mjs')

type Run = { status: number; stdout: string; stderr: string }
/** the yogurt command, as a terminal would run it against this profile */
const yogurt = (userData: string, ...args: string[]) => new Promise<Run>((resolve) => {
  execFile(process.execPath, [bin, ...args], { env: { ...process.env, YOGURT_USER_DATA: userData, NO_COLOR: '1' }, timeout: 120_000 },
    (error, stdout, stderr) => resolve({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr }))
})
const json = async <T>(userData: string, ...args: string[]): Promise<T> => {
  const run = await yogurt(userData, ...args, '--json')
  expect(run, run.stderr).toMatchObject({ status: 0 })
  return JSON.parse(run.stdout) as T
}

test('the yogurt command reads a library on its own, and asks a running Yogurt to transcribe again, summarize and answer', async () => {
  test.setTimeout(240_000)
  const userData = mkdtempSync(join(tmpdir(), 'yogurt-cli-'))
  const app = await electron.launch({ args: [main], env: { ...process.env, YOGURT_FAKE: '1', YOGURT_USER_DATA: userData } })
  let id = ''
  try {
    const page = await app.firstWindow()
    await expect(page.getByTestId('home')).toBeVisible()
    await page.locator('#workspace-actions').getByRole('button', { name: 'Record', exact: true }).click()
    await expect(page.getByTestId('note-state')).toHaveAttribute('data-state', 'recording')
    await page.getByTestId('note-transcript-toggle').click()
    await expect(page.getByTestId('transcript-line').first()).toBeVisible({ timeout: 30_000 })
    await page.getByTestId('note-stop').click()
    await expect(page.getByTestId('note-state')).toHaveAttribute('data-state', /^(stopped|done)$/)
    id = (await page.evaluate(() => window.yogurt.nav.current())).slice('/note/'.length)
    await expect.poll(() => page.evaluate(id => window.yogurt.transcript.canReread(id), id), { timeout: 30_000 }).toBe(true)
    // the summary written after the recording is in before the command asks for another
    await expect.poll(() => page.evaluate(id => window.yogurt.notes.get(id).then(n => n?.status), id), { timeout: 60_000 }).toBe('done')

    // reading: straight from the library file
    const status = await json<{ meetings: number; desktop: { running: boolean } }>(userData, 'status')
    expect(status.desktop.running).toBe(true)
    expect(status.meetings).toBeGreaterThan(0)
    const meetings = await json<Array<{ id: string; has_transcript: boolean }>>(userData, 'meetings')
    expect(meetings.find(m => m.id === id)?.has_transcript).toBe(true)
    const lines = await json<Array<{ text: string }>>(userData, 'transcript', id.slice(0, 8))
    expect(lines.length).toBeGreaterThan(0)
    const found = await json<Array<{ meeting_id: string }>>(userData, 'search', '--words-only', lines[0].text.split(/\s+/).slice(0, 3).join(' '))
    expect(found.map(p => p.meeting_id)).toContain(id)

    // work done by the running app
    const models = await json<{ speech: Array<{ id: string; engine: string; default?: true; unavailable?: string }>; notes: unknown[] }>(userData, 'models')
    const other = models.speech.find(m => m.engine === 'whisper' && !m.default && !m.unavailable)
    if (!other) throw new Error('The fake catalog needs another available Whisper model')
    const reread = await json<{ state: string; model: string; lines: number }>(userData, 'retranscribe', 'latest', '--model', other.id)
    expect(reread).toMatchObject({ state: 'done', model: other.id })
    expect(reread.lines).toBeGreaterThan(0)
    await expect.poll(() => page.evaluate(id => window.yogurt.meetings.get(id).then(m => m?.transcribedWith), id)).toBe(other.id)

    const summary = await json<{ state: string; summary?: string }>(userData, 'summarize', 'latest', '--instruction', 'Shorter')
    expect(summary.state).toBe('done')
    expect(summary.summary?.trim()).toBeTruthy()
    expect((await json<{ text: string }>(userData, 'summary', 'latest')).text.trim()).toBeTruthy()

    // the list says how the transcript and the summary that are there now were made
    type Made = { id: string; transcript: { state: string; lines: number; model: string | null; at: string | null; recording: boolean }; summary: { state: string; model: string | null; at: string | null } }
    const made = (await json<Made[]>(userData, 'meetings')).find(m => m.id === id)!
    expect(made.transcript).toMatchObject({ state: 'done', model: other.id, recording: true })
    expect(Date.parse(made.transcript.at!)).toBeGreaterThan(0)
    expect(made.summary.state).toBe('done')
    expect(made.summary.model).toBeTruthy()
    expect(Date.parse(made.summary.at!)).toBeGreaterThan(0)
    expect((await json<Made>(userData, 'show', 'latest')).transcript.model).toBe(other.id)

    const answer = await json<{ answer: string }>(userData, 'ask', 'What was this meeting about?')
    expect(answer.answer.trim()).toBeTruthy()

    // a meeting that is not there is refused by the command itself; a model that is not there, by the app
    expect((await yogurt(userData, 'summary', 'zzzzzzzz')).status).toBe(3)
    expect((await yogurt(userData, 'retranscribe', 'latest', '--model', 'no-such-model')).status).not.toBe(0)
  } finally { await app.close() }

  // Yogurt is closed: reading still works, and asking how things stand starts nothing (cliEngine.spec.ts has the jobs)
  expect((await json<Array<{ id: string }>>(userData, 'meetings')).map(m => m.id)).toContain(id)
  expect((await json<{ desktop: { running: boolean } }>(userData, 'status')).desktop.running).toBe(false)
})
