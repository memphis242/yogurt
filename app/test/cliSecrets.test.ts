import { expect, it, vi } from 'vitest'
import { checkNotesSecret, withNotesSecrets } from '../src/main/cli/secrets'
import type { CliApp } from '../src/main/cli/server'

it('rejects an unavailable or unreadable desktop key before a notes job starts', async () => {
  const ai = { kind: 'server' as const, url: 'https://model.example', key: 'k:c2VjcmV0' }
  const decryptString = vi.fn(() => 'key')
  for (const storage of [
    { isEncryptionAvailable: () => false, decryptString },
    { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'basic_text', decryptString },
    { isEncryptionAvailable: () => true, decryptString: () => { throw new Error('Locked') } },
  ]) expect(() => checkNotesSecret(ai, storage)).toThrowError(expect.objectContaining({ code: 'unavailable' }))
  const storage = { isEncryptionAvailable: () => true, decryptString }
  expect(() => checkNotesSecret(ai, storage)).not.toThrow()
  decryptString.mockClear()
  checkNotesSecret({ ...ai, key: 'b:c2VjcmV0' }, storage)
  expect(decryptString).not.toHaveBeenCalled()

  const summarize = vi.fn(async () => ({ state: 'queued' as const, model: 'local' })), ask = vi.fn()
  const wrapped = withNotesSecrets({ summarize, ask } as unknown as CliApp, () => checkNotesSecret(ai, { isEncryptionAvailable: () => false, decryptString }))
  const signal = new AbortController().signal
  await expect(wrapped.summarize({ id: 'meeting', wait: false }, () => {}, signal)).rejects.toMatchObject({ code: 'unavailable' })
  await expect(wrapped.ask({ question: 'Why?' }, () => {}, signal)).rejects.toMatchObject({ code: 'unavailable' })
  expect(summarize).not.toHaveBeenCalled()
  expect(ask).not.toHaveBeenCalled()
  await wrapped.summarize({ id: 'meeting', wait: false, model: 'local:small' }, () => {}, signal)
  expect(summarize).toHaveBeenCalledOnce()
})
