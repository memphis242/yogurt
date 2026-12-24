import { _electron as electron, expect, test } from '@playwright/test'
import { execFile, spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const main = join(import.meta.dirname, '../out/main/index.js')
const bin = join(import.meta.dirname, '../bin/yogurt.mjs')
const executable: string = createRequire(import.meta.url)('electron')
type Status = { desktop: { running: boolean; quiet: boolean; pid?: number } }
const living = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }

test('job commands start windowless Yogurt over SSH, idle quit, and hand off to a desktop start', async () => {
  test.skip(process.platform !== 'linux', 'The windowless display platform is Linux only')
  test.setTimeout(300_000)
  const profile = mkdtempSync(join(tmpdir(), 'yogurt-cli-engine-'))
  const env = { ...process.env, YOGURT_FAKE: '1', YOGURT_BACKGROUND: '1', YOGURT_USER_DATA: profile, YOGURT_FAKE_QUIET_MS: '4000', NO_COLOR: '1' }
  const sshEnv: NodeJS.ProcessEnv = { ...env }
  delete sshEnv.DISPLAY
  delete sshEnv.WAYLAND_DISPLAY
  const yogurt = (...args: string[]) => new Promise<{ status: number; stdout: string; stderr: string }>(resolve => {
    execFile(process.execPath, [bin, ...args], { env: sshEnv, timeout: 120_000 }, (error, stdout, stderr) => {
      resolve({ status: error ? typeof error.code === 'number' ? error.code : 1 : 0, stdout, stderr })
    })
  })
  const json = async <T>(...args: string[]): Promise<T> => {
    const result = await yogurt(...args, '--json')
    expect(result, result.stderr).toMatchObject({ status: 0 })
    return JSON.parse(result.stdout) as T
  }
  const owned = new Set<number>()
  const remember = async () => {
    const status = await json<Status>('status')
    if (status.desktop.pid) owned.add(status.desktop.pid)
    return status
  }
  try {
    // Record once through the app so the profile has real audio and a launch record.
    const app = await electron.launch({ args: [main], env })
    try {
      const page = await app.firstWindow()
      await expect(page.getByTestId('home')).toBeVisible()
      await page.locator('#workspace-actions').getByRole('button', { name: 'Record', exact: true }).click()
      await expect(page.getByTestId('note-state')).toHaveAttribute('data-state', 'recording')
      await page.getByTestId('note-transcript-toggle').click()
      await expect(page.getByTestId('transcript-line').first()).toBeVisible({ timeout: 30_000 })
      await page.getByTestId('note-stop').click()
      await expect(page.getByTestId('note-state')).toHaveAttribute('data-state', /^(stopped|done)$/)
      const id = (await page.evaluate(() => window.yogurt.nav.current())).slice('/note/'.length)
      await expect.poll(() => page.evaluate(id => window.yogurt.transcript.canReread(id), id), { timeout: 30_000 }).toBe(true)
      await expect.poll(() => page.evaluate(id => window.yogurt.notes.get(id).then(n => n?.status), id), { timeout: 60_000 }).toBe('done')
    } finally { await app.close() }
    expect((await json<Status>('status')).desktop.running).toBe(false)

    // Both terminal environments have no display and race the first startup.
    const [models] = await Promise.all([
      json<{ speech: Array<{ id: string; engine: string; default?: true; unavailable?: string }> }>('models'),
      json('models'),
    ])
    const started = await remember()
    expect(started.desktop).toMatchObject({ running: true, quiet: true })
    const other = models.speech.find(m => m.engine === 'whisper' && !m.default && !m.unavailable)
    if (!other) throw new Error('The fake catalog needs another Whisper model')
    expect(await json('retranscribe', 'latest', '--model', other.id)).toMatchObject({ state: 'done', model: other.id })
    const summary = await json<{ state: string; summary: string }>('summarize', 'latest')
    expect(summary.state).toBe('done')
    expect(summary.summary.trim()).toBeTruthy()
    expect((await json<{ answer: string }>('ask', 'What was this meeting about?')).answer.trim()).toBeTruthy()
    expect((await remember()).desktop.quiet).toBe(true)
    // Poll the pid: probing hello repeatedly would keep a quiet app connected.
    await expect.poll(() => living(started.desktop.pid!), { timeout: 30_000 }).toBe(false)
    owned.delete(started.desktop.pid!)
    expect((await json<Status>('status')).desktop.running).toBe(false)

    await json('models')
    const windowless = await remember()
    expect(windowless.desktop.quiet).toBe(true)
    // A person starts Electron with their own desktop environment and arguments.
    const desktop = spawn(executable, [main], { env, stdio: 'ignore' })
    let launchError: Error | undefined
    desktop.on('error', error => { launchError = error })
    if (desktop.pid) owned.add(desktop.pid)
    await expect.poll(async () => {
      if (launchError) throw launchError
      const status = await remember()
      return status.desktop.running && !status.desktop.quiet && status.desktop.pid !== windowless.desktop.pid
    }, { timeout: 40_000 }).toBe(true)
    await expect.poll(() => living(windowless.desktop.pid!), { timeout: 5000 }).toBe(false)
    owned.delete(windowless.desktop.pid!)
  } finally {
    // Every pid came from a process launched against this test's unique profile. Killed outright: asked to quit while
    // its window is still loading, Yogurt would stay up to ask about unsaved notes.
    for (const pid of owned) if (living(pid)) process.kill(pid, 'SIGKILL')
    await expect.poll(() => [...owned].some(living), { timeout: 10_000 }).toBe(false)
  }
})
