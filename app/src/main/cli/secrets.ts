import type { SavedNotesAi } from '../notesAi/router'
import { CliFailure, type CliApp } from './server'

type Storage = { isEncryptionAvailable(): boolean; getSelectedStorageBackend?(): string; decryptString(bytes: Buffer): string }
/** Fail before queueing a job: a missing desktop keychain must never select a backup model silently. */
export function checkNotesSecret(ai: SavedNotesAi | undefined, storage: Storage) {
  if (ai?.kind !== 'server' || !ai.key?.startsWith('k:')) return
  try {
    if (!storage.isEncryptionAvailable() || storage.getSelectedStorageBackend?.() === 'basic_text') throw new Error('No desktop keychain')
    storage.decryptString(Buffer.from(ai.key.slice(2), 'base64'))
  } catch {
    throw new CliFailure('unavailable', 'The saved notes model key cannot be unlocked in this session. The desktop keychain is unavailable or locked, as can happen over SSH. Open Yogurt in your desktop session and unlock its keychain, then run the command again, or choose a local notes model in Settings (summarize also accepts --model).')
  }
}

export function withNotesSecrets(app: CliApp, check: () => void): CliApp {
  return { ...app,
    summarize: async (params, emit, signal) => { if (params.model === undefined) check(); return app.summarize(params, emit, signal) },
    ask: async (params, emit, signal) => { check(); return app.ask(params, emit, signal) },
  }
}
