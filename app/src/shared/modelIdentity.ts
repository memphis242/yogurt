import type { Catalog } from '@yogurt/picker'

const fileOf = (url: string) => decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '')
const base = (path: string) => path.replace(/\\/g, '/').split('/').pop() ?? path
export function speechModelId(path: string, catalog: Catalog): string {
  const file = base(path)
  return [...catalog.asr, ...(catalog.parakeet ? [catalog.parakeet] : [])].find(m => fileOf(m.url) === file)?.id ?? `file:${file}`
}
export function localNotesSpec(path: string, catalog: Catalog): string {
  const file = base(path)
  for (const m of catalog.models) for (const b of m.builds) if (fileOf(b.url) === file) return `local:${m.id}${m.builds.length > 1 ? '/' + b.quant : ''}`
  return `local:${file}`
}
export const notesAiSpec = (ai: { kind: string; model?: string }) => ai.kind === 'ollama' || ai.kind === 'lmstudio' ? `${ai.kind}:${ai.model ?? ''}` : ai.kind
