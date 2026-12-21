import { _electron as electron, expect, test, type Page } from '@playwright/test'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openFromCorner } from './cornerNavigation'

// Settings → Models, "Which model does what" and "How each model runs", in test mode (a stand-in Mac with 34 GB and
// downloads that land at once): a model is chosen by hand for summaries, downloads and is then the one in use; how it
// runs is changed and put back.
const main = join(import.meta.dirname, '../out/main/index.js')
const pick = async (page: Page, testId: string, name: RegExp) => {
  await page.getByTestId(testId).click()
  await page.getByRole('option', { name }).click()
}

test('a model chosen by hand: offered when it fits, downloaded and used; its settings changed and put back', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'yogurt-e2e-'))
  const app = await electron.launch({ args: [main], env: { ...process.env, YOGURT_FAKE: '1', YOGURT_BACKGROUND: '1', YOGURT_USER_DATA: userData } })
  try {
    const page = await app.firstWindow()
    await expect(page.getByTestId('home')).toBeVisible()
    await expect.poll(() => page.evaluate(async () => (await window.yogurt.modelChoice.state()).automatic?.id), { timeout: 30_000 }).toBeTruthy()
    await openFromCorner(page, 'settings-open', 'models')
    const choice = page.getByTestId('settings-model-choice')
    await expect(choice.getByTestId('model-choice-summary')).toContainText('Automatic (')
    await expect(choice.getByTestId('model-choice-ask')).toHaveText('Same as summaries')
    await expect(choice.getByTestId('model-choice-small')).toHaveText('Same as summaries')
    // the 120B doesn't fit in 34 GB: named, never offered
    await expect(choice.getByTestId('model-choice-too-big')).toContainText('gpt-oss 120B')
    await choice.getByTestId('model-choice-summary').click()
    await expect(page.getByRole('option', { name: /gpt-oss 120B/ })).toHaveCount(0)
    // the stand-in computer writes fast with it, so it isn't marked slow (test/modelChoicePresentation covers a slow one)
    await expect(page.getByRole('option', { name: /Muse Glimmer 1\.5 30B · 15\.7 GB$/ })).toBeVisible()
    await page.keyboard.press('Escape')

    // chosen: it downloads, and is then what the summaries use
    await pick(page, 'model-choice-summary', /Muse Glimmer 1\.5 30B/)
    await expect(choice.getByTestId('model-choice-summary')).toContainText('Muse Glimmer 1.5 30B')
    await expect(choice.getByTestId('model-choice-summary-slow')).toHaveCount(0)
    await expect.poll(() => page.evaluate(async () => (await window.yogurt.modelChoice.state()).options.find(o => o.id === 'muse-glimmer-1.5-30b')?.here), { timeout: 30_000 }).toBe(true)
    expect(JSON.parse(readFileSync(join(userData, 'settings.json'), 'utf8')).localModels).toEqual({ summary: 'muse-glimmer-1.5-30b' })
    // in the list of what is on this computer, in use, so it can't be removed
    const row = page.getByTestId('settings-models').locator('.settings-model-row', { hasText: 'Muse Glimmer 1.5 30B' })
    await expect(row).toContainText('In use')
    await expect(row.getByRole('button', { name: /Remove/ })).toHaveCount(0)

    // how it runs: its makers' values, one changed, then put back
    const runtime = page.getByTestId('settings-model-runtime')
    await expect(runtime.getByTestId('model-runtime-model')).toHaveText('Muse Glimmer 1.5 30B')
    await expect(runtime.getByTestId('model-runtime-temperature')).toHaveValue('1')
    await expect(runtime.getByTestId('model-runtime-topK')).toHaveValue('64')
    await expect(runtime.getByTestId('model-runtime-reset')).toHaveCount(0)
    await runtime.getByTestId('model-runtime-temperature').fill('0.7')
    await runtime.getByTestId('model-runtime-temperature').press('Enter')
    await expect(runtime.getByTestId('model-runtime-reset')).toBeVisible()
    await runtime.getByTestId('model-runtime-processor').click()
    await expect(runtime.getByTestId('model-runtime-processor')).toHaveAttribute('aria-checked', 'true')
    expect(JSON.parse(readFileSync(join(userData, 'settings.json'), 'utf8')).modelRuntime).toEqual({ 'muse-glimmer-1.5-30b': { temperature: 0.7, processorOnly: true } })
    if (process.env.YOGURT_SHOTS) await page.screenshot({ path: join(process.env.YOGURT_SHOTS, 'model-choice.png'), fullPage: true })
    // a value the model can't take is put back as it was
    await runtime.getByTestId('model-runtime-temperature').fill('9')
    await runtime.getByTestId('model-runtime-temperature').press('Enter')
    await expect(runtime.getByTestId('model-runtime-temperature')).toHaveValue('0.7')
    await runtime.getByTestId('model-runtime-reset').click()
    await expect(runtime.getByTestId('model-runtime-temperature')).toHaveValue('1')
    await expect(runtime.getByTestId('model-runtime-processor')).toHaveAttribute('aria-checked', 'false')
    expect(JSON.parse(readFileSync(join(userData, 'settings.json'), 'utf8')).modelRuntime).toBeUndefined()

    // back to Automatic
    await pick(page, 'model-choice-summary', /^Automatic/)
    await expect(choice.getByTestId('model-choice-summary')).toContainText('Automatic (')
    await expect(choice.getByTestId('model-choice-summary-slow')).toHaveCount(0)
    expect(JSON.parse(readFileSync(join(userData, 'settings.json'), 'utf8')).localModels).toBeUndefined()
  } finally { await app.close() }
})
