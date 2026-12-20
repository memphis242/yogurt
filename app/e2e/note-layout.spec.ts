import { closeSettings, pressSettingsShortcut } from './cornerNavigation'
import { selectNoteVersion } from './noteVersion'
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { NoteView, Person } from '../src/shared/types'

const main = join(import.meta.dirname, '../out/main/index.js')
const zoom = { bundleId: 'us.zoom.xos', name: 'zoom.us' }

async function launch(env: Record<string, string> = {}) {
  const userData = mkdtempSync(join(tmpdir(), 'yogurt-e2e-'))
  const app = await electron.launch({ args: [main], env: { ...process.env, YOGURT_FAKE: '1', YOGURT_USER_DATA: userData, ...env } })
  const page = await app.firstWindow()
  await expect(page.getByTestId('home')).toBeVisible()
  return { app, page }
}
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
const clip = (app: ElectronApplication) => app.evaluate(async ({ clipboard }) => {
  const item = (await clipboard.read())[0]
  return item?.types.includes('text/plain') ? (await item.getType('text/plain') as Blob).text() : ''
})
/** the person's own clipboard, put back after a test that overwrites it (as in share.spec.ts) */
const keepClipboard = (app: ElectronApplication) => app.evaluate(async ({ clipboard }) => {
  const item = (await clipboard.read())[0]
  const get = async (type: string) => (item?.types.includes(type) ? (await item.getType(type) as Blob).text() : undefined)
  ;(globalThis as unknown as { __kept: Record<string, string | undefined> }).__kept = { 'text/plain': await get('text/plain'), 'text/html': await get('text/html') }
})
const putClipboardBack = (app: ElectronApplication) => app.evaluate(async ({ clipboard, ClipboardItem }) => {
  const kept = (globalThis as unknown as { __kept?: Record<string, string | undefined> }).__kept ?? {}
  const parts = Object.fromEntries(Object.entries(kept).filter(([, v]) => v)) as Record<string, string>
  if (Object.keys(parts).length) await clipboard.write([new ClipboardItem(parts)]); else clipboard.clear()
})
const notesOf = (page: Page, id: string) => page.evaluate((id) => window.yogurt.notes.get(id), id) as Promise<NoteView>

/** a meeting recorded, heard and written up: the note is open with enhanced notes done; its id */
async function finished(app: ElectronApplication, page: Page, attendees?: Person[]): Promise<string> {
  await fake(app, 'signals', { micApps: [], events: [] })
  await fake(app, 'signals', { micApps: [zoom], events: [] })
  await (await windowOf(app, '#prompt')).getByTestId('prompt-take-notes').click()
  await expect(page.getByTestId('note-state')).toHaveAttribute('data-state', 'recording')
  await page.getByTestId('note-transcript-toggle').click()
  await expect(page.getByTestId('transcript-line').filter({ hasText: 'The site goes live on Tuesday' })).toBeVisible({ timeout: 30_000 })
  const id = (await page.evaluate(() => window.yogurt.nav.current())).slice('/note/'.length)
  if (attendees) await page.evaluate(({ id, attendees }) => window.yogurt.meetings.setAttendees(id, attendees), { id, attendees })
  await page.getByTestId('note-stop').click()
  await page.getByTestId('note-summary-tab').click()
  await expect(page.getByTestId('note-enhanced')).toHaveAttribute('data-status', 'done', { timeout: 60_000 })
  return id
}

test('the workspace keeps Meetings and Back navigation, including a return from Settings', async () => {
  const { app, page } = await launch()
  try {
    await finished(app, page)
    const search = page.getByTestId('search-open')
    await expect(search).toBeVisible()
    expect(await search.evaluate((el) => getComputedStyle(el).getPropertyValue('-webkit-app-region'))).toBe('no-drag')
    await search.click()
    await expect(page.getByTestId('search-input')).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(search).toBeFocused()
    await page.getByTestId('nav-home').click()
    await expect(page.getByTestId('home')).toBeVisible()
    await page.getByTestId('past-note').first().click()
    await expect(page.getByTestId('note-title')).toBeVisible()
    await expect(page.getByTestId('nav-back')).toBeVisible()
    await pressSettingsShortcut(app, page)
    await expect(page.getByTestId('settings')).toBeVisible()
    await closeSettings(page)
    await expect(page.getByTestId('note-title')).toBeVisible()
    await expect(page.getByTestId('nav-back')).toBeVisible()
    await page.getByTestId('nav-home').click()
    await expect(page.getByTestId('home')).toBeVisible()
    await expect.poll(() => page.evaluate(() => window.yogurt.nav.current())).toBe('')
  } finally { await app.close() }
})

test('a narrow right-to-left note keeps its header controls and follows the visual tab order', async () => {
  const { app, page } = await launch({ YOGURT_SYSTEM_LANGUAGES: 'ar' })
  try {
    await fake(app, 'manyMeetings', 1)
    await page.reload()
    await page.setViewportSize({ width: 720, height: 520 })
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl')
    await page.getByTestId('past-note').click()
    const summary = page.getByTestId('note-summary-tab'), mine = page.getByTestId('note-notes-tab')
    await summary.press('ArrowLeft')
    await expect(mine).toBeFocused()
    await expect(page.getByTestId('note-mine')).toBeVisible()
    await mine.press('ArrowRight')
    await expect(summary).toBeFocused()
    await expect(page.getByTestId('note-enhanced-editor')).toBeVisible()
    const share = page.getByTestId('share-button')
    await share.click()
    await expect(page.getByTestId('share-menu')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(share).toBeFocused()
    await page.getByTestId('note-folders').click()
    await expect(page.getByTestId('folder-new')).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('note-folders')).toBeFocused()
  } finally { await app.close() }
})

test('Share beside the meeting controls offers explicit copy choices and Download a copy', async () => {
  const { app, page } = await launch()
  await keepClipboard(app)
  try {
    await finished(app, page)
    await expect(page.locator('#workspace-note-actions').getByTestId('share-button')).toHaveText('Share')
    await page.getByTestId('share-button').click()
    await expect(page.getByTestId('share-menu').getByRole('menuitem')).toHaveText(['Create link…', /^Copy summary/, /^Copy my notes/, /^Copy transcript/, 'Download a copy…'])
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('share-menu')).toHaveCount(0)
    await page.getByTestId('share-button').click()
    await page.getByTestId('share-copy-summary').click()
    await expect(page.getByTestId('share-said')).toHaveText('Copied')
    expect(await clip(app)).toContain('Launch plan')
    // the old buttons inside the note are gone: only the top bar has them
    await expect(page.getByTestId('share-button')).toHaveCount(1)
    await expect(page.getByTestId('note-menu-button')).toHaveCount(1)
  } finally { await putClipboardBack(app); await app.close() }
})

test('My notes and Summary tabs switch versions; summary actions regenerate', async () => {
  const { app, page } = await launch()
  try {
    const id = await finished(app, page)
    await expect(page.getByTestId('note-notes-tab')).toHaveAttribute('data-version', 'enhanced')
    await selectNoteVersion(page, 'mine')
    await expect(page.getByTestId('note-mine')).toBeVisible()
    await expect(page.getByTestId('note-notes-tab')).toHaveAttribute('data-version', 'mine')
    await page.getByTestId('note-menu-button').click()
    await page.getByTestId('note-write-again').click()
    await page.getByTestId('note-write-again-confirm').click()
    await expect(page.getByTestId('note-notes-tab')).toHaveAttribute('data-version', 'enhanced')
    await expect(page.getByTestId('note-enhanced')).toHaveAttribute('data-status', 'writing', { timeout: 30_000 })
    await expect(page.getByTestId('note-enhanced')).toHaveAttribute('data-status', 'done', { timeout: 30_000 })
    expect((await notesOf(page, id)).edited).toBe(false)
  } finally { await app.close() }
})

test('people added and removed by hand are saved, and the notes are written again with them', async () => {
  // no names from the fake call, so the meeting starts with nobody but the person
  const { app, page } = await launch({ YOGURT_FAKE_AX: 'denied' })
  try {
    const id = await finished(app, page)
    const editor = page.getByTestId('note-enhanced-editor')
    // With no calendar event linked, it offers to link one and says when the note was created, today included.
    const date = page.getByTestId('note-date')
    await expect(date).toContainText('Created ' + new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric' }).format(new Date()) + ', ')
    await expect(date).toHaveAccessibleName(/^Link a calendar event · Created /)
    await expect(date).not.toContainText('Link a calendar event', { useInnerText: true })
    await date.press('Enter')
    await expect(page.getByTestId('note-date-card')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(date).toBeFocused()
    await expect(page.getByTestId('note-attendees-summary')).toHaveText('Add attendees')
    await page.getByTestId('note-attendees').click()
    const card = page.getByTestId('people-card')
    await expect(card.getByTestId('note-date-card')).toHaveCount(0)
    await expect(card.getByText('Who was there', { exact: true })).toHaveCount(0)
    await expect(card.getByTestId('people-add')).toBeFocused()
    await expect(card.getByTestId('people-private')).toHaveText('Nothing is sent. This is only for your notes.')
    await expect(card.getByTestId('people-add')).toHaveAttribute('placeholder', 'Name or email')
    expect(await card.getByTestId('people-list').evaluate((list) => !!(list.compareDocumentPosition(document.querySelector('[data-testid="people-add"]')!) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true)
    await expect(card.locator('.person-initials')).toHaveCount(1)
    await expect(card.getByRole('heading', { name: 'Other people' })).toBeVisible()
    await expect(card.getByTestId('people-row')).toHaveCount(1)
    await expect(card.getByTestId('people-row').first()).toContainText('(me)')
    await card.getByTestId('people-add').fill('Maya Chen maya@example.com')
    await page.keyboard.press('Enter')
    await expect(card.getByTestId('people-row')).toHaveCount(2)
    await expect(card.getByTestId('people-count')).toHaveCount(0)
    await expect(card.getByTestId('people-name')).toHaveText('Maya Chen')
    await expect(card.getByTestId('people-email')).toHaveText('maya@example.com')
    await page.mouse.move(0, 0)
    await expect(card.getByTestId('people-remove')).toHaveCSS('opacity', '0')
    await card.getByTestId('people-remove').focus()
    await expect(card.getByTestId('people-remove')).toHaveCSS('outline-style', 'none')
    await expect(card.getByTestId('people-remove')).toHaveCSS('opacity', '1')
    await expect(page.getByTestId('note-attendees-summary')).toHaveText('Maya')
    expect((await page.evaluate((id) => window.yogurt.meetings.get(id), id))?.attendees).toEqual([{ name: 'Maya Chen', email: 'maya@example.com' }])
    await expect(editor).toContainText('With Maya Chen.', { timeout: 30_000 })
    const attendee = card.getByTestId('people-row').filter({ has: page.getByTestId('people-name') })
    await attendee.hover()
    await attendee.getByTestId('people-remove').click()
    await expect(card.getByTestId('people-row')).toHaveCount(1)
    await expect.poll(async () => (await page.evaluate(id => window.yogurt.meetings.get(id), id))?.attendees).toEqual([])
    await expect(editor).not.toContainText('With Maya Chen.', { timeout: 30_000 })
    await expect(page.getByTestId('note-people-changed')).toHaveCount(0)
  } finally { await app.close() }
})

test('edited summaries can dismiss an attendee change until membership changes again', async ({}, testInfo) => {
  const { app, page } = await launch({ YOGURT_FAKE_AX: 'denied', YOGURT_FAKE_LLM_MS: '2' })
  try {
    const ann = { name: 'Ann Lee', email: null }
    const id = await finished(app, page, [ann, ann])
    await page.evaluate(id => window.yogurt.meetings.rename(id, 'Launch follow-up'), id)
    const editor = page.getByTestId('note-enhanced-editor')
    await editor.fill('My edited launch plan')
    await expect.poll(async () => (await notesOf(page, id)).edited).toBe(true)
    const banner = page.getByTestId('note-people-changed')
    await page.getByTestId('note-attendees').click()
    const removeAnn = page.getByTestId('people-row').filter({ hasText: 'Ann Lee' }).getByRole('button', { name: 'Remove from meeting', exact: true })
    await expect(removeAnn).toHaveCount(2)
    await removeAnn.last().click()
    await expect(removeAnn).toHaveCount(1)
    expect((await notesOf(page, id)).peopleChanged).toBe(false)
    await expect(banner).toHaveCount(0)
    await page.getByTestId('people-add-open').click()
    await page.getByTestId('people-add').fill('Maya Chen')
    await page.keyboard.press('Enter')
    await expect(banner).toContainText('The attendee list has changed.')
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('people-card')).toHaveCount(0)
    const close = banner.getByRole('button', { name: 'Close', exact: true })
    await expect(close).not.toHaveAttribute('title')
    await close.hover()
    await expect(page.getByRole('tooltip')).toHaveText('Close')
    await page.emulateMedia({ colorScheme: null }) // Let the window follow Yogurt's appearance setting.
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate(theme => window.yogurt.settings.setTheme(theme), theme)
      await expect.poll(() => page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches)).toBe(theme === 'dark')
      await expect(close).toBeVisible()
      await page.screenshot({ path: testInfo.outputPath(`attendee-notice-${theme}.png`) })
    }
    // The notice floats on the Ask row: closing it gives the note no room back, so nothing moves.
    const readingHeight = () => page.locator('.note-reading-area').evaluate(area => area.getBoundingClientRect().height)
    const withNotice = await readingHeight()
    await close.press('Enter')
    await expect(banner).toHaveCount(0)
    expect(await readingHeight()).toBe(withNotice)
    await page.getByTestId('nav-home').click()
    await page.getByTestId('past-note').filter({ hasText: 'Launch follow-up' }).click()
    await expect(editor).toHaveText('My edited launch plan')
    await expect(banner).toHaveCount(0)
    await page.getByTestId('note-attendees').click()
    await removeAnn.click()
    await expect(banner).toBeVisible()
    await banner.getByRole('button', { name: 'Regenerate summary' }).click()
    await page.getByTestId('note-write-again-confirm').click()
    await expect(editor).toContainText('With Maya Chen.', { timeout: 30_000 })
    await expect(banner).toHaveCount(0)
  } finally { await app.close() }
})

test('linking an event updates the date chip, people chip and Summary separately', async () => {
  const { app, page } = await launch()
  try {
    const id = await finished(app, page)
    const row = page.getByTestId('note-metadata')
    await expect(row.getByRole('term')).toHaveText(['Meeting', 'People', 'Folder'])
    const date = page.getByTestId('note-date')
    await date.click()
    await expect(page.getByTestId('note-date-events-toggle')).toHaveCount(0)
    await page.getByTestId('note-date-event').filter({ hasText: 'Team standup' }).click()
    await expect(page.getByTestId('note-title')).toHaveText('Team standup')
    await expect(date).toHaveAccessibleName(/^Team standup, /)
    await expect(date).not.toContainText('Team standup', { useInnerText: true })
    await expect(page.getByTestId('note-attendees-summary')).toHaveText('Ann, Bo')
    await page.keyboard.press('Escape')
    await expect(date).toBeFocused()
    const timeOffset = () => date.evaluate(el =>
      el.querySelector('.note-date-chip-time')!.getBoundingClientRect().left - el.getBoundingClientRect().left)
    const withoutName = await timeOffset()
    const fittedWidth = await row.evaluate(el => Array.from(el.children).reduce(
      (sum, item) => sum + item.getBoundingClientRect().width, 2 * parseFloat(getComputedStyle(el).columnGap)))
    await page.getByTestId('note-title').getByRole('button').click()
    await page.getByTestId('note-title-input').fill('Launch decisions')
    await page.getByTestId('note-title-input').press('Enter')
    await expect(date).toContainText('Team standup', { useInnerText: true })
    expect(await timeOffset()).toBeGreaterThan(withoutName)
    // A little room for the name must not leave a gap when it disappears.
    const partial = await page.addStyleTag({ content: `.note-properties { width:calc(${fittedWidth}px + 2ch) }` })
    await expect(date.locator('.note-date-chip-name')).toBeHidden()
    await expect(date.locator('.note-date-chip-time')).toBeVisible()
    expect(await timeOffset()).toBeCloseTo(withoutName)
    await partial.evaluate(style => { style.parentNode?.removeChild(style) })
    // The note can be much narrower than the window with both side panels open.
    const narrow = await page.addStyleTag({ content: '.home-note { width:320px }' })
    await expect(date.locator('.note-date-chip-name')).toBeHidden()
    await expect(date.locator('.note-date-chip-time')).toBeVisible()
    await expect(date).toHaveAccessibleName(/^Team standup, /)
    const people = page.getByTestId('note-attendees')
    await expect(people.locator('.note-people-icon')).toBeVisible()
    await expect(people.getByTestId('note-attendees-summary').locator('span')).toBeHidden()
    await expect(people).toHaveAccessibleName('Ann, Bo')
    await expect(people).toHaveAttribute('title', /Ann Lee.*Bo Park/)
    const layout = await row.evaluate(el => {
      const bounds = el.getBoundingClientRect()
      const chips = ['note-date', 'note-attendees', 'note-folders'].map(id =>
        el.querySelector(`[data-testid="${id}"]`)!.getBoundingClientRect())
      return {
        oneLine: chips.every(r => Math.abs(r.top - chips[0].top) < 2 && r.height === chips[0].height),
        fits: chips.every((r, i) => r.width > 0 && r.left >= (i ? chips[i - 1].right : bounds.left) && r.right <= bounds.right),
      }
    })
    expect(layout).toEqual({ oneLine: true, fits: true })
    await people.click()
    await expect(page.getByTestId('people-row')).toHaveCount(3)
    await narrow.evaluate(style => { style.parentNode?.removeChild(style) })
    expect((await page.evaluate((id) => window.yogurt.meetings.get(id), id))?.eventId).toMatch(/^fake-standup:/)
    await expect(page.getByTestId('note-enhanced-editor')).toContainText('With Ann Lee, Bo Park.', { timeout: 30_000 })
  } finally { await app.close() }
})

test('a follow-up email can still be requested through the ordinary Ask composer', async () => {
  const { app, page } = await launch()
  try {
    await finished(app, page)
    await page.getByTestId('chat-open').click()
    await expect(page.getByTestId('chat-input')).toHaveAttribute('placeholder', 'Ask anything')
    await expect(page.getByTestId('chat-follow-up')).toHaveCount(0)
    await page.getByTestId('chat-input').fill('Write a follow-up email')
    await page.getByTestId('chat-input').press('Enter')
    await expect(page.getByTestId('chat-question')).toContainText('follow-up email')
    await expect(page.getByTestId('chat-answer')).toBeVisible({ timeout: 30_000 })
    await expect(page.getByTestId('note-topbar')).toBeVisible()
  } finally { await app.close() }
})
