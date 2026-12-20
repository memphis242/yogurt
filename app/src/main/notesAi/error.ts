import { t } from '../../shared/i18n'

/**
 * Another AI for notes failed. The message is plain words for the person: shown on the note, in Ask and in Settings.
 * unreachable: it never got to answer (not installed, not signed in, not running, too slow), so a local model kept as
 * a backup can write it instead. signIn: which one to open so the person can sign in.
 */
export class NotesAiError extends Error {
  constructor(message: string, readonly unreachable = false, readonly signIn?: 'claude' | 'codex') { super(message) }
}

/** each way it can fail, said the same way wherever it happens; name: Claude Code, Ollama, a server's address… */
export const notesAiFailed = {
  gone: (name: string) => new NotesAiError(t('{name} isn’t on this computer anymore.', { name }), true),
  unreachable: (name: string) => new NotesAiError(t('Yogurt couldn’t reach {name}. Check that it’s running.', { name }), true),
  signedOut: (name: string, kind: 'claude' | 'codex') => new NotesAiError(t('{name} isn’t signed in. Sign in to {name}, then try again.', { name }), true, kind),
  key: (name: string) => new NotesAiError(t('{name} didn’t accept the key.', { name })),
  model: (name: string, model: string) => new NotesAiError(t('{name} doesn’t have the model “{model}”.', { name, model })),
  slow: (name: string) => new NotesAiError(t('{name} took too long to answer.', { name }), true),
  stalled: (name: string) => new NotesAiError(t('{name} stopped answering.', { name }), true),
  /** reason: what the AI itself said, cut short */
  answer: (name: string, reason: string) => new NotesAiError(t('{name} couldn’t answer: {reason}', { name, reason: reason.trim().slice(0, 300) })),
}
