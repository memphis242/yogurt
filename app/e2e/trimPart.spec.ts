import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const main = join(import.meta.dirname, '../out/main/index.js')
async function launch() {
  const userData = mkdtempSync(join(tmpdir(), 'yogurt-trim-'))
  const app = await electron.launch({ args: [main], env: { ...process.env, YOGURT_FAKE: '1', YOGURT_USER_DATA: userData } })
  const page = await app.firstWindow()
  await expect(page.getByTestId('home')).toBeVisible()
  return { app, page, userData }
}
const fake = <T>(app: ElectronApplication, fn: string, arg?: unknown): Promise<T> =>
  app.evaluate((_e, [fn, arg]) => (globalThis as unknown as Record<string, Record<string, (a?: unknown) => unknown>>).__fake__[fn as string](arg), [fn, arg] as const) as Promise<T>

test('Remove a part opens with the selected lines, removes them and silences the audio there; Keep only notes leaves the notes', async () => {
  const { app, page, userData } = await launch()
  try {
    const id = await fake<string>(app, 'bigMeeting', 8)
    await page.evaluate(async id => { await window.yogurt.notes.setMine(id, 'Keep the launch decision.', 1) }, id)
    await fake(app, 'go', `/note/${id}`)
    await page.getByRole('tab', { name: 'Transcript', exact: true }).click()
    const lines = page.getByTestId('transcript-line')
    await expect(lines.first()).toBeVisible()
    const before = await page.evaluate(id => window.yogurt.transcript.get(id), id)
    // select the second and third lines, as a person would to remove them
    await page.evaluate(() => {
      const els = document.querySelectorAll('[data-testid="transcript-line"]')
      const r = document.createRange(); r.setStart(els[1], 0); r.setEnd(els[2], els[2].childNodes.length)
      const s = window.getSelection()!; s.removeAllRanges(); s.addRange(r)
    })
    const [from, to] = await page.evaluate(() => {
      const els = [...document.querySelectorAll<HTMLElement>('[data-testid="transcript-line"]')]
      return [Number(els[1].dataset.start), Math.max(Number(els[1].dataset.end), Number(els[2].dataset.end))]
    })
    await page.getByTestId('recording-menu').click()
    await page.getByTestId('recording-trim').click()
    const dialog = page.getByTestId('recording-trim-confirm')
    await expect(dialog).toBeVisible()
    const clock = (ms: number) => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` }
    await expect(page.getByTestId('recording-trim-from')).toHaveValue(clock(from))
    await expect(page.getByTestId('recording-trim-to')).toHaveValue(clock(Math.ceil(to / 1000) * 1000))
    await page.waitForTimeout(400); await dialog.screenshot({ path: join(process.env.SHOT_DIR ?? userData, 'trim-dialog.png') })
    await page.getByTestId('recording-trim-to').fill('nonsense')
    await expect(page.getByTestId('recording-trim-yes')).toBeDisabled()
    await page.getByTestId('recording-trim-to').fill(clock(Math.ceil(to / 1000) * 1000))
    // a steady tone in place of the fake meeting's silent stand-in, 16-bit at 4 kHz
    const rate = 4000, seconds = 8
    const wav = Buffer.alloc(44 + rate * seconds * 2)
    wav.write('RIFF', 0); wav.writeUInt32LE(36 + rate * seconds * 2, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22)
    wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(rate * seconds * 2, 40)
    for (let i = 0; i < rate * seconds; i++) wav.writeInt16LE(1000, 44 + i * 2)
    writeFileSync(join(userData, 'meetings', id, 'me.wav'), wav)
    await page.getByTestId('recording-trim-yes').click()
    await expect(dialog).toHaveCount(0)
    const after = await page.evaluate(id => window.yogurt.transcript.get(id), id)
    const gone = before.filter(l => l.startMs < Math.ceil(to / 1000) * 1000 && l.endMs > Math.floor(from / 1000) * 1000)
    expect(gone.length).toBeGreaterThanOrEqual(2)
    expect(after).toHaveLength(before.length - gone.length)
    const trimmed = readFileSync(join(userData, 'meetings', id, 'me.wav'))
    const sample = (ms: number) => trimmed.readInt16LE(44 + Math.floor(ms * rate / 1000) * 2)
    const [a, b] = [Math.floor(from / 1000) * 1000, Math.ceil(to / 1000) * 1000]
    expect([sample(a + 1), sample(b - 1)]).toEqual([0, 0])
    if (a > 0) expect(sample(a - 1)).toBe(1000)
    expect(sample(b + 1)).toBe(1000)
    await expect(page.getByTestId('player')).toBeVisible()

    await page.getByTestId('recording-menu').click()
    await page.getByTestId('recording-keep-notes').click()
    await expect(page.getByTestId('recording-keep-notes-confirm')).toBeVisible()
    await page.waitForTimeout(400); await page.getByTestId('recording-keep-notes-confirm').screenshot({ path: join(process.env.SHOT_DIR ?? userData, 'keep-notes-dialog.png') })
    await page.getByTestId('recording-keep-notes-yes').click()
    await expect(page.getByTestId('player')).toHaveCount(0)
    expect(await page.evaluate(id => window.yogurt.transcript.get(id), id)).toEqual([])
    expect(existsSync(join(userData, 'meetings', id, 'me.wav'))).toBe(false)
    expect((await page.evaluate(id => window.yogurt.notes.get(id), id)).mine).toBe('Keep the launch decision.')
  } finally { await app.close() }
})
