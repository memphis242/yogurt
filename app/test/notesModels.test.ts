import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Catalog } from '@yogurt/picker'
import { notesModels, notesModelChoice, resolveNotesModel } from '../src/main/notesModels'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const catalog = { models: [{ id: 'small', name: 'Small', builds: [{ quant: 'q4', url: 'https://models.test/small.gguf', sizeGB: 1 }] }, { id: 'large', name: 'Large', builds: [{ quant: 'q4', url: 'https://models.test/large4.gguf', sizeGB: 4 }, { quant: 'q8', url: 'https://models.test/large8.gguf', sizeGB: 8 }] }] } as Catalog
it('lists catalog builds, custom regular files, providers, defaults and remote use', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yogurt-notes-models-')); dirs.push(dir)
  mkdirSync(join(dir, 'llm')); writeFileSync(join(dir, 'llm/small.gguf'), 'model'); writeFileSync(join(dir, 'llm/custom.gguf'), 'custom')
  symlinkSync(join(dir, 'llm/custom.gguf'), join(dir, 'llm/link.gguf'))
  const models = notesModels({ catalog, dir, defaultPath: join(dir, 'llm/small.gguf'), found: { claude: '/claude', codex: '/codex', ollama: ['qwen'], lmstudio: ['gemma'] } })
  expect(models.find(m => m.spec === 'local:small')).toMatchObject({ installed: true, default: true })
  expect(models.find(m => m.spec === 'local:large/q8')).toMatchObject({ installed: false, bytes: 8e9 })
  expect(models.some(m => m.spec.includes('link'))).toBe(false)
  expect(models.find(m => m.spec === 'claude')?.remote).toBe(true)
  expect(models.find(m => m.spec === 'ollama:qwen')?.remote).toBeUndefined()
  expect(notesModelChoice(resolveNotesModel('custom', models), { catalog, dir }).path).toBe(join(dir, 'llm/custom.gguf'))
  expect(() => resolveNotesModel('large', models)).toThrow()
  expect(() => resolveNotesModel('local:large/q4', models)).toThrow()
  expect(() => resolveNotesModel('missing', models)).toThrow()
  const server = notesModels({ catalog, dir, saved: { kind: 'server', url: 'https://model.test/v1' } }).find(m => m.kind === 'server')!
  expect(server).toMatchObject({ default: true, remote: true })
  expect(() => resolveNotesModel('server', [server])).toThrow()
})
it('does not follow a linked model directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yogurt-notes-links-')); dirs.push(dir)
  mkdirSync(join(dir, 'outside')); writeFileSync(join(dir, 'outside/small.gguf'), 'model'); symlinkSync(join(dir, 'outside'), join(dir, 'llm'))
  expect(notesModels({ catalog, dir }).every(m => !m.installed)).toBe(true)
})
