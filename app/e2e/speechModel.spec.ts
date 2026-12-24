import { _electron as electron, expect, test } from '@playwright/test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const main = join(import.meta.dirname, '../out/main/index.js')

test('confirms a speech model and replaces the saved recording transcript with it', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'yogurt-speech-model-'))
  const app = await electron.launch({ args: [main], env: { ...process.env, YOGURT_FAKE: '1', YOGURT_USER_DATA: userData } })
  try {
    const page = await app.firstWindow()
    await expect(page.getByTestId('home')).toBeVisible()
    await page.locator('#workspace-actions').getByRole('button', { name: 'Record', exact: true }).click()
    await expect(page.getByTestId('note-state')).toHaveAttribute('data-state', 'recording')
    await page.getByTestId('note-transcript-toggle').click()
    await expect(page.getByTestId('transcript-line').first()).toBeVisible({ timeout: 30_000 })
    await page.getByTestId('note-stop').click()
    await expect(page.getByTestId('note-state')).toHaveAttribute('data-state', /^(stopped|done)$/)
    await page.getByTestId('note-transcript-toggle').click()
    const id = (await page.evaluate(() => window.yogurt.nav.current())).slice('/note/'.length)
    await expect.poll(() => page.evaluate(id => window.yogurt.transcript.canReread(id), id), { timeout: 30_000 }).toBe(true)
    const chip = page.getByTestId('speech-model-chip')
    await expect(chip).toBeEnabled({ timeout: 60_000 })
    const models = await page.evaluate(() => window.yogurt.transcript.models())
    const chosen = models.find(model => model.engine === 'whisper' && !model.default && !model.unavailable)
    if (!chosen) throw new Error('The fake catalog needs another available Whisper model')
    await page.evaluate(() => {
      const state = globalThis as typeof globalThis & { speechModelReplacements?: string[] }
      state.speechModelReplacements = []
      window.yogurt.transcript.onReplaced(id => state.speechModelReplacements!.push(id))
    })
    await chip.click()
    const row = page.getByRole('menuitemradio').filter({ hasText: chosen.name })
    await expect(row).toHaveAttribute('aria-checked', 'false')
    await row.click()
    await expect(page.getByTestId('speech-model-confirm')).toBeVisible()
    expect(await page.evaluate(id => window.yogurt.meetings.get(id).then(m => m?.transcribedWith), id)).not.toBe(chosen.id)
    await page.getByTestId('speech-model-confirm-yes').click()
    await expect(page.getByTestId('speech-model-confirm')).toHaveCount(0)
    await expect.poll(() => page.evaluate(id => (globalThis as typeof globalThis & { speechModelReplacements?: string[] }).speechModelReplacements?.includes(id), id), { timeout: 60_000 }).toBe(true)
    await expect.poll(() => page.evaluate(id => window.yogurt.meetings.get(id).then(m => m?.transcribedWith), id)).toBe(chosen.id)
    await expect(chip).toBeEnabled({ timeout: 30_000 })
    await expect(chip).toContainText(chosen.name)
    await chip.click()
    await expect(row).toHaveAttribute('aria-checked', 'true')
  } finally { await app.close() }
})
