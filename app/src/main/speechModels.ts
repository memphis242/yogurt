import type { Catalog } from '@yogurt/picker'
import { lstatSync, readdirSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import type { SpeechModelInfo } from '../shared/cliProtocol'
import { fileNameFor, isVerified } from './downloader'
import type { Installed, Item } from './setup'

type Location = { catalog: Catalog; dir: string }
type Options = Location & { installed?: Installed; parakeetUnavailable?: string | null; sha256Override?: string }
const stat = (path: string) => {
  try { return lstatSync(path) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
}
const regular = (path: string) => !!stat(path)?.isFile()
const entries = (catalog: Catalog) => [...catalog.asr.map(model => ({ model, engine: 'whisper' as const })),
  ...(catalog.parakeet ? [{ model: catalog.parakeet, engine: 'parakeet' as const }] : [])]

/** A catalog model's destination and download, or a regular custom file's destination. */
export function speechModelFile(id: string, o: Location): { path: string; item?: Item } {
  const entry = entries(o.catalog).find(e => e.model.id === id)
  const dir = join(o.dir, 'asr')
  if (entry) {
    const m = entry.model, fileName = fileNameFor(m.url)
    if (stat(dir) && !stat(dir)?.isDirectory()) throw new SpeechModelError('The models/asr folder must be a regular folder. Remove its link and put the model files there.')
    for (const suffix of ['', '.ok', '.part']) {
      const path = join(dir, fileName + suffix), file = stat(path)
      if (file && !file.isFile()) throw new SpeechModelError(`Remove the link or folder at ${path} before downloading this speech model.`)
    }
    return { path: join(dir, fileName), item: { url: m.url, sha256: m.sha256, bytes: m.bytes ?? m.sizeGB * 1e9, dir, fileName } }
  }
  const file = id.startsWith('file:') ? id.slice(5) : ''
  if (!stat(dir)?.isDirectory() || !file || basename(file) !== file || file.includes('\\') || !file.endsWith('.bin') || !regular(join(dir, file))) throw new SpeechModelError(`Speech model ${id} is missing. Put its .bin file in the models/asr folder.`)
  return { path: join(dir, file) }
}

export function speechModels(o: Options): SpeechModelInfo[] {
  const dir = join(o.dir, 'asr'), catalogFiles = new Set<string>()
  const directory = !!stat(dir)?.isDirectory()
  const i = o.installed
  const defaults = new Set((i ? i.parakeet && i.lid && !o.parakeetUnavailable ? [i.parakeet] : [i.asr] : []).filter((p): p is string => !!p).map(p => resolve(p)))
  const decorate = (m: SpeechModelInfo, path: string): SpeechModelInfo => ({ ...m, ...(defaults.has(resolve(path)) ? { default: true } : {}),
    ...(m.engine === 'parakeet' && o.parakeetUnavailable ? { unavailable: o.parakeetUnavailable } : {}) })
  const models = entries(o.catalog).map(({ model: m, engine }) => {
    const file = fileNameFor(m.url), path = join(dir, file)
    catalogFiles.add(file)
    return decorate({ id: m.id, name: m.name, engine, bytes: m.bytes ?? m.sizeGB * 1e9,
      installed: directory && regular(path) && regular(path + '.ok') && isVerified(dir, file, o.sha256Override ?? m.sha256) }, path)
  })
  try {
    if (!directory) return models
    for (const file of readdirSync(dir).sort()) {
      if (!file.endsWith('.bin') || catalogFiles.has(file)) continue
      const path = join(dir, file), stat = lstatSync(path)
      if (!stat.isFile()) continue
      models.push(decorate({ id: `file:${file}`, name: file, engine: /parakeet/i.test(file) ? 'parakeet' : 'whisper', installed: true, bytes: stat.size, custom: true }, path))
    }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  return models
}

export class SpeechModelError extends Error {
  constructor(message: string) { super(message); this.name = 'SpeechModelError' }
}

export function resolveSpeechModel(spec: string, models: SpeechModelInfo[]): SpeechModelInfo {
  const exact = models.find(m => m.id === spec)
  if (exact) return exact
  const query = spec.trim().toLowerCase()
  const matches = query ? models.filter(m => m.id.toLowerCase().includes(query) || m.name.toLowerCase().includes(query)) : []
  if (matches.length === 1) return matches[0]
  throw new SpeechModelError(matches.length ? `Speech model "${spec}" matches several models: ${matches.map(m => m.id).join(', ')}. Choose an exact id.`
    : `No speech model matches "${spec}". Available models: ${models.map(m => m.id).join(', ')}.`)
}
