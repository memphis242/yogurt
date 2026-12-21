import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { createServer } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { closeSettings, openFromCorner } from './cornerNavigation'
import { createTeamServer } from '../../team/src/server.ts'
import { asChanges } from '../../team/src/protocol.ts'

const main = join(import.meta.dirname, '../out/main/index.js')
const zoom = { bundleId: 'us.zoom.xos', name: 'zoom.us' }
const fake = <T>(app: ElectronApplication, fn: string, arg?: unknown): Promise<T> =>
  app.evaluate((_e, [fn, arg]) => (globalThis as unknown as Record<string, Record<string, (a?: unknown) => unknown>>).__fake__[fn as string](arg), [fn, arg] as const) as Promise<T>
const windowOf = async (app: ElectronApplication, hash: string): Promise<Page> => {
  for (let i = 0; i < 100; i++) {
    const w = app.windows().find((p) => p.url().includes(hash))
    if (w) return w
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error(`no ${hash} window`)
}

test.setTimeout(180_000)
test('a meeting recorded with a team server connected shows live there as it is said, arrives whole once written up, and can be taken back', async () => {
  // a real team server, and Bob: another member, asking it what Ada's Yogurt sent
  const team = createTeamServer({ file: join(mkdtempSync(join(tmpdir(), 'yogurt-team-')), 'team.db') })
  const http = createServer((req, res) => team.handle(req, res))
  await new Promise<void>((done) => http.listen(0, '127.0.0.1', done))
  const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`
  const ada = team.addMember('Ada'), bob = team.addMember('Bob')
  const asBob = (path: string) => fetch(base + path, { headers: { Authorization: `Bearer ${bob}` } })
  const changes = async () => asChanges(await (await asBob('/v1/changes')).json())!.changes

  const userData = mkdtempSync(join(tmpdir(), 'yogurt-e2e-'))
  const app = await electron.launch({ args: [main], env: { ...process.env, YOGURT_FAKE: '1', YOGURT_USER_DATA: userData } })
  const page = await app.firstWindow()
  try {
    await expect(page.getByTestId('home')).toBeVisible()
    await openFromCorner(page, 'settings-open', 'connections')
    await expect(page.getByTestId('settings-open-team')).toContainText('Off')
    await page.getByTestId('settings-open-team').click()
    const panel = page.getByTestId('team-settings')
    await expect(page.getByTestId('team-connect')).toBeDisabled()
    // each thing that can be wrong says so, and nothing connects
    await page.getByTestId('team-url').fill('not a place:'); await page.getByTestId('team-key').fill(ada)
    await page.getByTestId('team-connect').click()
    await expect(page.getByTestId('team-problem')).toHaveText('That is not a web address.')
    await page.getByTestId('team-url').fill(base); await page.getByTestId('team-key').fill('x'.repeat(43))
    await page.getByTestId('team-connect').click()
    await expect(page.getByTestId('team-problem')).toHaveText('The team server did not accept this access key.')
    await page.getByTestId('team-key').fill(ada)
    await page.getByTestId('team-key').press('Enter')
    await expect(page.getByTestId('team-who')).toHaveText('Connected as Ada')
    await expect(page.getByTestId('team-where')).toHaveText(base)
    // the key is nowhere on the page once it is saved
    await expect(panel.locator('input')).toHaveCount(0)
    for (const id of ['team-auto', 'team-live']) {
      await expect(page.getByTestId(id)).toHaveAttribute('aria-checked', 'false')
      await page.getByTestId(id).click()
      await expect(page.getByTestId(id)).toHaveAttribute('aria-checked', 'true')
    }
    await page.screenshot({ path: process.env.TEAM_SHOT ?? join(userData, 'team.png') })
    await closeSettings(page)

    // a call: recorded, and shown on the server while it is said
    await fake(app, 'signals', { micApps: [], events: [] })
    await fake(app, 'signals', { micApps: [zoom], events: [] })
    await (await windowOf(app, '#prompt')).getByTestId('prompt-take-notes').click()
    await expect(page.getByTestId('note-state')).toHaveAttribute('data-state', 'recording')
    await page.getByRole('tab', { name: 'Transcript', exact: true }).click()
    await expect(page.getByTestId('transcript-line').filter({ hasText: 'The site goes live on Tuesday' })).toBeVisible({ timeout: 30_000 })
    let liveId = ''
    await expect.poll(async () => { const live = (await (await asBob('/v1/live')).json()).live as Array<{ id: string; owner: string; ended: boolean }>; liveId = live[0]?.id ?? ''; return live.map((s) => `${s.owner}:${s.ended}`) }).toEqual(['Ada:false'])
    await expect.poll(async () => {
      const r = await asBob(`/v1/live/${liveId}/events`), reader = r.body!.pipeThrough(new TextDecoderStream()).getReader()
      let text = ''
      while (!text.includes('\n\n')) text += (await reader.read()).value ?? ''
      await reader.cancel()
      return text
    }, { timeout: 15_000 }).toContain('The site goes live on Tuesday')
    // the same transcript inside Yogurt, read-only, as a teammate sees it
    await fake(app, 'go', '/team-live')
    await page.getByTestId('team-live-row').first().click()
    await expect(page.getByTestId('team-live-status')).toHaveAttribute('data-status', 'live')
    await expect(page.getByTestId('team-live-line').filter({ hasText: 'The site goes live on Tuesday' })).toBeVisible({ timeout: 15_000 })
    await page.screenshot({ path: (process.env.TEAM_SHOT ?? join(userData, 'team.png')).replace(/\.png$/, '-live.png') })
    await fake(app, 'go', `/note/${liveId}`)
    // nothing of the meeting itself is on the server until it is finished
    expect(await changes()).toEqual([])

    await page.getByTestId('note-stop').click()
    await page.getByRole('tab', { name: 'Summary', exact: true }).click()
    await expect(page.getByTestId('note-enhanced')).toHaveAttribute('data-status', 'done', { timeout: 60_000 })
    await expect.poll(async () => (await (await asBob('/v1/live')).json()).live.map((s: { ended: boolean }) => s.ended)).toEqual([true])
    await expect.poll(async () => (await changes()).filter((c) => c.kind === 'meeting' && c.id === liveId && !!c.record?.summary).length, { timeout: 30_000 }).toBe(1)
    const got = (await changes()).find((c) => c.kind === 'meeting')!
    expect(got.owner).toBe('Ada')
    expect(got.kind === 'meeting' && got.record!.transcript.map((l) => l.text).join(' ')).toContain('The site goes live on Tuesday')

    // its Share menu takes it back, and the server then holds nothing of it
    await page.getByTestId('share-button').click()
    await expect(page.getByTestId('share-team')).toHaveText('Stop sharing with team')
    await expect(page.getByTestId('share-team-live')).toBeVisible()
    await page.getByTestId('share-team').click()
    await expect(page.getByTestId('share-said')).toHaveText('No longer shared with your team')
    await expect.poll(async () => (await changes()).map((c) => c.kind === 'meeting' && c.deleted === true)).toEqual([true])
    expect(JSON.stringify(await changes())).not.toContain('Tuesday')
    await page.getByTestId('share-button').click()
    await expect(page.getByTestId('share-team')).toHaveText('Share with team')
  } finally {
    await app.close()
    http.closeAllConnections(); http.close(); team.close()
  }
})
