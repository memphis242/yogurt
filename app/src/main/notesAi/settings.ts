import { t } from '../../shared/i18n'
import { NOTES_AI_KINDS, notesAiName, notesAiTool, serverAddress, type NotesAi, type NotesAiResult, type NotesAiState } from '../../shared/notesAi'
import { loadSettings, updateSettings } from '../settings'
import type { Llm } from '../notes/enhance'
import type { SetupController } from '../setup'
import { NotesAiError, notesAiFailed } from './error'
import type { Found } from './detect'
import { serverModels } from './server'
import type { NotesRouter, SavedNotesAi } from './router'

/** a short question any working AI answers at once */
const TEST_PROMPT = 'Reply with only the word OK.'
/** Claude Code and Codex take a few seconds to start; a server may load its model first */
const TEST_MS = 120_000

/**
 * Settings → Models → AI model. Picking another AI first asks it a short question. Only when it answers is the
 * choice saved. The local notes models stay as a backup (it writes when the chosen AI can't be reached) until the
 * person deletes them; that runs between jobs, never under a summary being written. Picking the local model again
 * is instant with the backup, else it downloads again, as on a first install.
 */
export function createNotesAiSettings(d: {
  /** settings.json */
  file: string
  seal: (plain: string) => string
  open: (sealed: string) => string
  router: Pick<NotesRouter, 'problem'>
  provider: (ai: SavedNotesAi, signal?: AbortSignal) => Llm
  detect: () => Promise<Found>
  setup: Pick<SetupController, 'notesBytes' | 'dropNotesModels' | 'restoreNotes' | 'notesPath' | 'notesDownloadBytes' | 'notesToDownload'>
  /** runs once the job now running is done, with this computer's model let go */
  afterCurrentJob: (job: () => Promise<void>) => Promise<void>
  /** the choice changed: waiting notes and answers go on with the new one */
  changed: () => void
  testMs?: number
}) {
  const saved = (): SavedNotesAi | undefined => loadSettings(d.file).notesAi
  const failed = (error: string, signIn?: 'claude' | 'codex'): NotesAiResult => ({ ok: false, error, ...(signIn ? { signIn } : {}) })

  /** the saved key, only for the address it was saved with */
  const keyFor = (url: string): string | undefined => {
    const s = saved()
    return s?.kind === 'server' && s.url === url && s.key ? d.open(s.key) : undefined
  }

  return {
    async state(): Promise<NotesAiState> {
      const found = await d.detect(), s = saved()
      const { key, ...rest } = s ?? { kind: 'local' as const }
      const current = { ...rest, ...(key ? { hasKey: true } : {}) }
      const offered = NOTES_AI_KINDS.filter((k) => k === 'local' || k === 'server' || k === current.kind || found[k])
      const models = { ollama: found.ollama, lmstudio: found.lmstudio }
      // the chosen one is gone: said before the next note fails
      const gone = current.kind !== 'local' && current.kind !== 'server' && !found[current.kind]
        ? (current.kind === 'claude' || current.kind === 'codex' ? notesAiFailed.gone : notesAiFailed.unreachable)(notesAiTool(current)).message : undefined
      const problem = gone ?? d.router.problem()
      const kept = !!d.setup.notesPath()
      return { current, offered, models, local: { kept, bytes: kept ? d.setup.notesBytes() : d.setup.notesDownloadBytes(), downloads: kept ? [] : d.setup.notesToDownload() }, ...(problem ? { problem } : {}) }
    },

    /** a server's models, for the picker; its key typed now, or the one saved for that address */
    async models(raw: string, key?: string): Promise<string[]> {
      const url = serverAddress(raw)
      if (!url) return []
      return serverModels(url, { key: key?.trim() || keyFor(url), name: notesAiName({ kind: 'server', url }) }).catch(() => [])
    },

    async use(input: NotesAi & { key?: string }): Promise<NotesAiResult> {
      if (input.kind === 'local') {
        if (saved()) { updateSettings(d.file, { notesAi: undefined }); d.setup.restoreNotes(); d.changed() }
        return { ok: true, localBytes: 0 }
      }
      let ai: SavedNotesAi = { kind: input.kind }
      if (input.kind === 'server') {
        const url = serverAddress(input.url ?? '')
        if (!url) return failed(t('Enter the server’s address, starting with http:// or https://.'))
        ai = { kind: 'server', url }
      }
      if (input.kind === 'ollama' || input.kind === 'lmstudio' || input.kind === 'server') {
        const model = input.model?.trim()
        if (!model) return failed(t('Pick a model.'))
        ai = { ...ai, model }
      }
      const key = ai.kind === 'server' ? input.key?.trim() || keyFor(ai.url!) : undefined
      const name = notesAiName(ai)
      const timeout = AbortSignal.timeout(d.testMs ?? TEST_MS)
      try {
        const reply = await d.provider({ ...ai, ...(key ? { key } : {}) }, timeout).chat(TEST_PROMPT, () => {})
        if (timeout.aborted) return failed(notesAiFailed.slow(name).message)
        if (!reply.trim()) return failed(t('{name} answered with nothing.', { name }))
      } catch (e) {
        console.warn('NOTES', `${name} failed its test`, e)
        return e instanceof NotesAiError ? failed(e.message, e.signIn) : failed(notesAiFailed.answer(name, e instanceof Error ? e.message : String(e)).message)
      }
      updateSettings(d.file, { notesAi: { ...ai, ...(key ? { key: d.seal(key) } : {}) } })
      console.info('NOTES', `notes are written by ${ai.kind}${ai.model ? ` (${ai.model})` : ''}`)
      d.changed()
      return { ok: true, localBytes: d.setup.notesBytes() }
    },

    /** the person chose to delete the local models kept as a backup: the space they free */
    deleteLocal(): number {
      const bytes = d.setup.notesBytes()
      // unless the local model was picked again meanwhile
      void d.afterCurrentJob(async () => { if (saved()) await d.setup.dropNotesModels() }).catch((e) => console.error('removing the notes models failed', e))
      return bytes
    },
  }
}
