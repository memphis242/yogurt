import type { Catalog } from '@yogurt/picker'
import { lstatSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { NotesModelInfo } from '../shared/cliProtocol'
import { sentTo, type NotesAi } from '../shared/notesAi'
import { fileNameFor } from './downloader'
import type { Found } from './notesAi/detect'

const stat = (path: string) => {
  try { return lstatSync(path) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
}
export type NotesChoice = { readonly spec: string } & ({ readonly path: string; readonly ai?: never } | { readonly path?: never; readonly ai: NotesAi & { kind: 'claude' | 'codex' | 'ollama' | 'lmstudio' } })
type Options = { catalog: Catalog; dir: string; defaultPath?: string; saved?: NotesAi; found?: Found }
const builds = (catalog: Catalog) => catalog.models.flatMap(m => m.builds.map(b => ({ spec: `local:${m.id}${m.builds.length > 1 ? '/' + b.quant : ''}`, name: m.builds.length > 1 ? `${m.name} (${b.quant})` : m.name, file: fileNameFor(b.url), bytes: b.sizeGB * 1e9 })))
const aiSpec = (ai: NotesAi) => ai.kind === 'ollama' || ai.kind === 'lmstudio' ? `${ai.kind}:${ai.model ?? ''}` : ai.kind

/** The same local files and detected providers that Settings offers. Links are never models. */
export function notesModels(o: Options): NotesModelInfo[] {
  const dir = join(o.dir, 'llm'), directory = stat(dir)?.isDirectory(), known = builds(o.catalog)
  const saved = o.saved?.kind !== 'local' ? o.saved : undefined
  const local = (spec: string, name: string, file: string, bytes: number): NotesModelInfo => ({ spec, name, kind: 'local', installed: !!directory && !!stat(join(dir, file))?.isFile(), bytes,
    ...(!saved && o.defaultPath && resolve(o.defaultPath) === resolve(dir, file) ? { default: true } : {}) })
  const result = known.map(m => local(m.spec, m.name, m.file, m.bytes))
  if (directory) for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith('.gguf') || known.some(m => m.file === file)) continue
    const info = stat(join(dir, file))
    if (info?.isFile()) result.push(local(`local:${file}`, file, file, info.size))
  }
  const add = (ai: NotesAi, installed: boolean) => {
    const spec = aiSpec(ai)
    if (result.some(m => m.spec === spec)) return
    result.push({ spec, name: ai.model ?? ({ claude: 'Claude', codex: 'ChatGPT', lmstudio: 'LM Studio', ollama: 'Ollama', server: 'Model server', local: '' }[ai.kind]), kind: ai.kind, installed,
      ...(saved && spec === aiSpec(saved) ? { default: true } : {}), ...(sentTo(ai) ? { remote: true } : {}) })
  }
  for (const kind of ['claude', 'codex'] as const) if (o.found?.[kind]) add({ kind }, true)
  for (const kind of ['ollama', 'lmstudio'] as const) for (const model of o.found?.[kind] ?? []) add({ kind, model }, true)
  if (saved) {
    const available = () => {
      switch (saved.kind) {
        case 'server': return true
        case 'claude': case 'codex': return !!o.found?.[saved.kind]
        case 'ollama': case 'lmstudio': return (o.found?.[saved.kind] ?? []).includes(saved.model ?? '')
        case 'local': return false
      }
    }
    add(saved, available())
  }
  return result
}

export class NotesModelError extends Error {
  constructor(message: string, readonly code: 'not-found' | 'unavailable' = 'not-found') { super(message); this.name = 'NotesModelError' }
}
export function resolveNotesModel(spec: string, models: NotesModelInfo[]): NotesModelInfo {
  const exact = models.find(m => m.spec === spec), query = spec.trim().toLowerCase()
  const matches = exact ? [exact] : query ? models.filter(m => m.spec.toLowerCase().includes(query) || m.name.toLowerCase().includes(query)) : []
  if (matches.length !== 1) throw new NotesModelError(matches.length ? `Notes model "${spec}" matches several models: ${matches.map(m => m.spec).join(', ')}. Choose an exact spec.` : `No notes model matches "${spec}". Available models: ${models.map(m => m.spec).join(', ')}.`)
  const model = matches[0]
  if (model.kind === 'server') throw new NotesModelError('The model server can only be used as the default chosen in Settings. Leave out --model.', 'unavailable')
  if (!model.installed) throw new NotesModelError(model.kind === 'local' ? `Download ${model.spec} in Settings → Models before using it.` : `Start or install ${model.name}, then choose it in Settings → Models.`, 'unavailable')
  return model
}
export function notesModelChoice(model: NotesModelInfo, o: Pick<Options, 'catalog' | 'dir'>): NotesChoice {
  if (model.kind === 'local') {
    const file = builds(o.catalog).find(m => m.spec === model.spec)?.file ?? model.spec.slice(6)
    return { spec: model.spec, path: join(o.dir, 'llm', file) }
  }
  if (model.kind === 'server') throw new NotesModelError('Use the model server through the default in Settings.', 'unavailable')
  return { spec: model.spec, ai: { kind: model.kind, ...(['ollama', 'lmstudio'].includes(model.kind) ? { model: model.spec.slice(model.kind.length + 1) } : {}) } }
}
