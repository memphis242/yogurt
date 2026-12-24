import { notesAiSpec } from '../../shared/modelIdentity'
import type { Llm } from '../notes/enhance'
import type { NotesModelOptions, NotesModel } from '../notes/model'
import { guessTokens } from '../chat'
import { CONTEXT } from '../../shared/engine-protocol'
import { LOCAL_SERVERS, notesAiName, notesAiTool, type NotesAi } from '../../shared/notesAi'
import { t } from '../../shared/i18n'
import { forOs } from '../../shared/platform'
import { NotesAiError, notesAiFailed } from './error'
import { cliLlm } from './cli'
import { serverLlm } from './server'

/** what Settings keeps: the choice, and a server's key sealed with the system keychain */
export type SavedNotesAi = NotesAi & { key?: string }

/** Claude Code and Codex read far more than a meeting; a server here is assumed to read what this computer's model does */
const CLI_CONTEXT = 128_000

/** The chosen AI as the notes need it. key: the plain key, for a server only. Throws in plain words when it is gone. */
export function providerLlm(ai: SavedNotesAi, o: { cli: (kind: 'claude' | 'codex') => string | undefined
  /** where Ollama and LM Studio answer (their usual addresses; test mode's stand-ins) */
  servers?: Partial<Record<'ollama' | 'lmstudio', string>>; signal?: AbortSignal }): Llm {
  const name = notesAiTool(ai)
  const count = async (texts: string[]) => texts.map(guessTokens)
  if (ai.kind === 'claude' || ai.kind === 'codex') {
    const file = o.cli(ai.kind)
    if (!file) throw notesAiFailed.gone(name)
    return { contextSize: CLI_CONTEXT, count, ...cliLlm({ kind: ai.kind, file, signal: o.signal }) }
  }
  if (ai.kind === 'local') throw new Error('this computer’s model is not a provider')
  const url = (ai.kind === 'server' ? ai.url : (o.servers ?? LOCAL_SERVERS)[ai.kind]) ?? ''
  return { contextSize: CONTEXT, count, ...serverLlm({ url, model: ai.model ?? '', key: ai.kind === 'server' ? ai.key : undefined, name, signal: o.signal }) }
}

/**
 * The one way to the notes model. Summaries, titles, short lines, folder suggestions and Ask all call llm(): this
 * computer's model, or the AI chosen in Settings → Models. Nothing else asks which one it is, apart from what only
 * this computer's model can do (reading ahead, Ask's tools), which asks local(). When the chosen AI can't be reached
 * and the local model was kept as a backup, the backup writes it, and fallback() says so.
 */
export function createNotesRouter(o: {
  local: Pick<NotesModel, 'llm' | 'needsLoad' | 'unload' | 'loaded'>
  /** this computer's notes model is downloaded (kept as a backup while another AI is chosen) */
  localReady: () => boolean
  /** the saved choice; nothing: this computer */
  saved: () => SavedNotesAi | undefined
  provider: (ai: SavedNotesAi, signal?: AbortSignal) => Llm
  /** what the local model reads at once: with a backup, prompts are cut to fit it, so falling back never overflows it */
  backupContext?: number
}) {
  /** the last failure, kept for Settings while the choice is the same one */
  let last: { choice: string; message: string } | undefined
  const chosen = () => { const ai = o.saved(); return ai && ai.kind !== 'local' ? ai : undefined }
  const choiceOf = (ai: SavedNotesAi) => JSON.stringify([ai.kind, ai.url, ai.model])
  const note = (ai: SavedNotesAi, e: unknown) => { if (e instanceof NotesAiError) last = { choice: choiceOf(ai), message: e.message } }
  const unreachable = (e: unknown) => e instanceof NotesAiError && e.unreachable
  return {
    local: () => !chosen(),
    /** notes can be written: another AI is chosen, or this computer's model is in */
    ready: () => !!chosen() || o.localReady(),
    async llm(signal?: AbortSignal, options?: NotesModelOptions): Promise<Llm> {
      if (options?.model?.path) return o.local.llm(signal, options)
      if (options?.model?.ai) return { ...o.provider(options.model.ai, signal), modelSpec: () => options.model!.spec }
      const ai = chosen()
      if (!ai) return o.local.llm(signal)
      const backup = o.localReady()
      /** set once the backup took over: the rest of this job goes to it too */
      let local: Llm | undefined
      const fallBack = async (e: unknown) => {
        note(ai, e)
        if (!backup || !unreachable(e) || signal?.aborted) throw e
        console.info('NOTES', `${ai.kind} couldn't be reached: the local model writes this instead`)
        return local ??= await o.local.llm(signal)
      }
      let llm: Llm
      try { llm = o.provider(ai, signal) } catch (e) { llm = await fallBack(e) }
      const line = () => local && forOs({ mac: t('Written on this Mac because {name} couldn’t be reached.', { name: notesAiName(ai) }),
        other: t('Written on this PC because {name} couldn’t be reached.', { name: notesAiName(ai) }) }, process.platform)
      return {
        ...llm,
        contextSize: backup && o.backupContext ? Math.min(llm.contextSize, o.backupContext) : llm.contextSize,
        fallback: line,
        modelSpec: () => local ? local.modelSpec?.() : notesAiSpec(ai),
        chat: async (prompt, onToken, opts) => {
          if (local) return local.chat(prompt, onToken, opts)
          let wrote = false
          try {
            const r = await llm.chat(prompt, (text) => { wrote = true; onToken(text) }, opts)
            last = undefined
            return r
          } catch (e) {
            // something was already shown: never swapped for another model's words
            if (wrote) { note(ai, e); throw e }
            return (await fallBack(e)).chat(prompt, onToken, opts)
          }
        },
      }
    },
    needsLoad: (options?: NotesModelOptions) => options?.model ? !!options.model.path && !!o.local.needsLoad(options) : !chosen() && !!o.local.needsLoad(),
    unload: () => o.local.unload(),
    loaded: () => o.local.loaded(),
    problem: () => { const ai = chosen(); return ai && last?.choice === choiceOf(ai) ? last.message : undefined },
  }
}
export type NotesRouter = ReturnType<typeof createNotesRouter>
