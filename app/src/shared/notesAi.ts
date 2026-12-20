/**
 * Who writes the notes, titles and Ask's answers: this computer's own model (the default), or another AI the person
 * picked in Settings → Models. Speech, search and the voice model always stay on this computer.
 */
export const NOTES_AI_KINDS = ['local', 'claude', 'codex', 'ollama', 'lmstudio', 'server'] as const
export type NotesAiKind = typeof NOTES_AI_KINDS[number]
/** url and model: a server's (Ollama and LM Studio have their own address); a key goes from Settings to main, never back */
export type NotesAi = { kind: NotesAiKind; url?: string; model?: string }
export type NotesAiState = {
  current: NotesAi & { hasKey?: boolean }
  /** this computer and a server always; the others only when found here (or already chosen) */
  offered: NotesAiKind[]
  models: Partial<Record<'ollama' | 'lmstudio', string[]>>
  /** the local notes models: kept (in use, or as a backup) and their size, or the size to download them again */
  /** downloads: what switching back to this computer would download first, in order (none while kept) */
  local: { kept: boolean; bytes: number; downloads: { name: string; bytes: number }[] }
  /** what went wrong with the chosen one, in plain words */
  problem?: string
}
/** localBytes: what deleting the local models would free; signIn: it isn't signed in, and can be opened to sign in */
export type NotesAiResult = { ok: true; localBytes: number } | { ok: false; error: string; signIn?: 'claude' | 'codex' }

/** where Ollama and LM Studio answer on this computer, the OpenAI way */
export const LOCAL_SERVERS = { ollama: 'http://127.0.0.1:11434/v1', lmstudio: 'http://127.0.0.1:1234/v1' } as const

// what people know them as: Claude Code signs in as their Claude, Codex as their ChatGPT
const NAMES = { claude: 'Claude', codex: 'ChatGPT', ollama: 'Ollama', lmstudio: 'LM Studio' } as const
/** product names are never translated; a server goes by its address */
export const notesAiName = (ai: NotesAi): string => ai.kind === 'server' ? hostOf(ai.url) : ai.kind === 'local' ? '' : NAMES[ai.kind]
/** the tool itself, for what to do when it fails ("Claude Code isn’t signed in. Sign in to Claude Code…") */
export const notesAiTool = (ai: NotesAi): string => ai.kind === 'claude' ? 'Claude Code' : ai.kind === 'codex' ? 'Codex' : notesAiName(ai)

/** a server's address as typed, tidied: http(s) only, no trailing slash, and /v1 when only the host was given */
export function serverAddress(raw: string): string | undefined {
  try {
    const url = new URL(raw.trim())
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    const path = url.pathname.replace(/\/+$/, '')
    return `${url.origin}${path || '/v1'}`
  } catch { return undefined }
}

const hostOf = (url = '') => { try { return new URL(url).hostname.replace(/^\[|\]$/g, '') } catch { return url } }
export const onThisComputer = (url: string): boolean => /^(localhost|127(\.\d+){3}|::1)$/.test(hostOf(url))

/** where meeting text goes when this AI writes the notes; undefined: it stays on this computer */
export function sentTo(ai: NotesAi): { company: string; app: string } | { address: string } | undefined {
  if (ai.kind === 'claude') return { company: 'Anthropic', app: NAMES.claude }
  if (ai.kind === 'codex') return { company: 'OpenAI', app: NAMES.codex }
  if (ai.kind === 'server' && !onThisComputer(ai.url ?? '')) return { address: hostOf(ai.url) }
  return undefined
}
