import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const main = join(import.meta.dirname, '../out/main/index.js')
const shots = process.env.YOGURT_SHOTS

async function launch() {
  const userData = mkdtempSync(join(tmpdir(), 'yogurt-e2e-'))
  const app = await electron.launch({ colorScheme: null, args: [main], env: { ...process.env, YOGURT_FAKE: '1', YOGURT_USER_DATA: userData } })
  const page = await app.firstWindow()
  await expect(page.getByTestId('home')).toBeVisible()
  return { app, page }
}
const fake = <T>(app: ElectronApplication, fn: string, arg?: unknown): Promise<T> =>
  app.evaluate((_e, [fn, arg]) => (globalThis as unknown as Record<string, Record<string, (a?: unknown) => unknown>>).__fake__[fn as string](arg), [fn, arg] as const) as Promise<T>
const folder = (page: Page, name: string) => page.getByTestId('sidebar-folder').filter({ has: page.getByRole('button', { name, exact: true }) })
async function menu(page: Page, name: string, item: string) {
  await folder(page, name).getByTestId('sidebar-folder-open').click({ button: 'right' })
  await page.getByTestId(item).click()
}
async function name(page: Page, text: string) {
  await expect(page.getByTestId('folder-name-input')).toBeFocused()
  await page.keyboard.type(text)
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('folder-title')).toHaveText(text)
}

test('folders nest: a folder inside another, folded away, moved, and its page shows where it sits and what it holds', async () => {
  const { app, page } = await launch()
  try {
    await fake(app, 'manyMeetings', { n: 2, clean: true })
    await page.reload()
    await page.getByTestId('folder-create').click()
    await name(page, 'Work')
    await menu(page, 'Work', 'sidebar-folder-subfolder')
    await expect(page.getByTestId('folder-name')).toContainText('New folder in “Work”')
    await name(page, 'Acme')
    await expect(folder(page, 'Acme')).toHaveAttribute('data-depth', '1')
    await expect(folder(page, 'Work')).toHaveAttribute('data-depth', '0')

    // the page of a folder inside another: where it sits, and the parent lists it
    await expect(page.getByTestId('folder-trail')).toHaveText(/Work/)
    const meetings = await page.evaluate(async () => (await window.yogurt.meetings.cards({ limit: 5 })).map(m => m.id))
    const acme = (await page.evaluate(async () => (await window.yogurt.folders.list()).find(f => f.name === 'Acme')!.id))
    await page.evaluate(async ([f, m]) => { await window.yogurt.folders.add(f, m) }, [acme, meetings[0]] as const)
    await page.getByTestId('folder-trail').getByRole('button', { name: 'Work' }).click()
    await expect(page.getByTestId('folder-title')).toHaveText('Work')
    await expect(page.getByTestId('folder-subfolders')).toContainText('Acme')
    // a parent folder holds what its subfolders hold
    await expect(page.getByTestId('past-note')).toHaveCount(1)
    if (shots) await page.screenshot({ path: join(shots, 'nested-sidebar.png') })

    // folded away, and the fold stays across a reload
    await folder(page, 'Work').getByTestId('sidebar-folder-twisty').click()
    await expect(folder(page, 'Acme')).toHaveCount(0)
    await page.reload()
    await expect(folder(page, 'Work')).toBeVisible()
    await expect(folder(page, 'Acme')).toHaveCount(0)
    await folder(page, 'Work').getByTestId('sidebar-folder-open').focus()
    await page.keyboard.press('ArrowRight')
    await expect(folder(page, 'Acme')).toBeVisible()

    // Move to…: not into itself, then out to the top level
    await menu(page, 'Work', 'sidebar-folder-move')
    await expect(page.getByTestId(`folder-move-${acme}`)).toBeDisabled()
    await page.keyboard.press('Escape')
    await menu(page, 'Acme', 'sidebar-folder-move')
    if (shots) await page.getByTestId('folder-move').screenshot({ path: join(shots, 'nested-move.png') })
    await page.getByTestId('folder-move-top').check()
    await page.getByTestId('folder-move-save').click()
    await expect(page.getByTestId('folder-move')).toHaveCount(0)
    await expect(folder(page, 'Acme')).toHaveAttribute('data-depth', '0')
    await expect(folder(page, 'Work').getByTestId('sidebar-folder-twisty')).toHaveCount(0)
  } finally { await app.close() }
})
