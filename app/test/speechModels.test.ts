import { afterEach, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Catalog } from '@yogurt/picker'
import bundled from '../../catalog/catalog.json'
import { resolveSpeechModel, speechModelFile, speechModels, SpeechModelError } from '../src/main/speechModels'

const catalog = bundled as unknown as Catalog
const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })))
function folder() {
  const dir = mkdtempSync(join(tmpdir(), 'speech-models-')); dirs.push(dir)
  mkdirSync(join(dir, 'asr'))
  return { catalog, dir }
}
it('lists catalog files by verification and only regular custom .bin files directly in asr', () => {
  const o = folder(), turbo = catalog.asr[0], small = catalog.asr[1]
  const path = speechModelFile(turbo.id, o).path
  writeFileSync(path, 'model'); writeFileSync(path + '.ok', turbo.sha256)
  writeFileSync(speechModelFile(small.id, o).path, 'unverified')
  for (const name of ['custom.bin', 'My-PARAKEET.bin', 'download.bin.part', 'custom.bin.tested']) writeFileSync(join(o.dir, 'asr', name), 'abc')
  mkdirSync(join(o.dir, 'asr', 'nested.bin'))
  writeFileSync(join(o.dir, 'asr', 'nested.bin', 'hidden.bin'), 'abc')
  symlinkSync(path, join(o.dir, 'asr', 'link.bin'))
  const models = speechModels({ ...o, installed: { asr: path }, parakeetUnavailable: 'parakeet-server is not in this build' })
  expect(models.find(m => m.id === turbo.id)).toMatchObject({ installed: true, default: true, bytes: turbo.bytes })
  expect(models.find(m => m.id === small.id)?.installed).toBe(false)
  expect(models.filter(m => m.custom).map(m => m.id)).toEqual(['file:My-PARAKEET.bin', 'file:custom.bin'])
  expect(models.find(m => m.id === 'file:My-PARAKEET.bin')).toMatchObject({ engine: 'parakeet', bytes: 3, unavailable: expect.any(String) })
  expect(models.find(m => m.id === 'file:custom.bin')).toMatchObject({ engine: 'whisper', installed: true })
  expect(speechModelFile('file:custom.bin', o).path).toBe(join(o.dir, 'asr', 'custom.bin'))
  expect(() => speechModelFile('file:../outside.bin', o)).toThrow(SpeechModelError)
  expect(() => speechModelFile('file:link.bin', o)).toThrow(SpeechModelError)
})
it('resolves exact ids before unique substrings and names candidates for ambiguous or unknown specs', () => {
  const models = speechModels(folder())
  expect(resolveSpeechModel(catalog.asr[1].id, models).id).toBe(catalog.asr[1].id)
  expect(resolveSpeechModel('TURBO', models).id).toBe(catalog.asr[0].id)
  expect(resolveSpeechModel('parakeet', models).id).toBe(catalog.parakeet!.id)
  for (const spec of ['whisper', 'missing', '']) {
    expect(() => resolveSpeechModel(spec, models)).toThrow(SpeechModelError)
    try { resolveSpeechModel(spec, models) } catch (error) { expect((error as Error).message).toContain(catalog.asr[0].id) }
  }
  const exact = { ...models[0], id: 'whisper' }
  expect(resolveSpeechModel('whisper', [...models, exact])).toBe(exact)
})
it('marks Parakeet as the computer choice and rejects a catalog file replaced by a link', () => {
  const o = folder(), pk = speechModelFile(catalog.parakeet!.id, o).path
  const models = speechModels({ ...o, installed: { asr: '/whisper.bin', parakeet: pk, lid: '/lid.bin' } })
  expect(models.filter(m => m.default).map(m => m.id)).toEqual([catalog.parakeet!.id])
  const whisper = speechModelFile(catalog.asr[0].id, o).path
  writeFileSync(pk, 'abc'); symlinkSync(pk, whisper); writeFileSync(whisper + '.ok', catalog.asr[0].sha256)
  expect(speechModels(o).find(m => m.id === catalog.asr[0].id)?.installed).toBe(false)
})

it('never follows an asr folder link or downloads through a linked catalog destination', () => {
  const o = folder(), other = folder()
  writeFileSync(join(other.dir, 'asr', 'outside.bin'), 'abc')
  rmSync(join(o.dir, 'asr'), { recursive: true })
  symlinkSync(join(other.dir, 'asr'), join(o.dir, 'asr'))
  expect(speechModels(o).some(m => m.custom || m.installed)).toBe(false)
  expect(() => speechModelFile('file:outside.bin', o)).toThrow(SpeechModelError)
  expect(() => speechModelFile(catalog.asr[0].id, o)).toThrow(SpeechModelError)
})
