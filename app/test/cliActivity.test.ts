import { expect, it, vi } from 'vitest'
import { validResult, AppClient } from '../src/cli/appClient'
import { meetingActivity } from '../src/cli/activity'
import { CliError } from '../src/cli/errors'
import type { Context } from '../src/cli/context'

it('checks the activity result, including nested states, progress and models', () => {
  const transcription = { state: 'transcribing', ms: 20, ofMs: 100, model: 'small' }
  expect(validResult('activity', { meetings: [] })).toBe(true)
  expect(validResult('activity', { meetings: [{ id: 'a', transcription, summary: { state: 'writing' } }] })).toBe(true)
  expect(validResult('activity', { meetings: [{ id: 'a', transcription: { ...transcription, ms: null, model: null } }] })).toBe(true)
  for (const value of [{}, { meetings: [null] }, { meetings: [{ id: 'a' }] }, { meetings: [{ id: 'a', summary: { state: 'done' } }] },
    ...[{ ms: -1 }, { ofMs: '100' }, { state: 'done' }, { model: 3 }, { ms: Infinity }].map(patch => ({ meetings: [{ id: 'a', transcription: { ...transcription, ...patch } }] }))]) expect(validResult('activity', value)).toBe(false)
})
it('asks an existing app, closes the client, and degrades quietly only when offline', async () => {
  const err = vi.fn(), ctx = { profile: '/profile', err } as unknown as Context
  const request = vi.fn(async () => ({ meetings: [{ id: 'a', summary: { state: 'waiting' } }] })), close = vi.fn()
  const connect = vi.fn(async () => ({ request, close }) as unknown as AppClient)
  expect(await meetingActivity(ctx, connect)).toHaveLength(1)
  expect(request).toHaveBeenCalledWith('activity', {})
  expect(close).toHaveBeenCalledOnce()
  await meetingActivity(ctx, async () => { throw new CliError('Offline', 4) })
  expect(err).not.toHaveBeenCalled()
  await meetingActivity(ctx, async () => { throw new Error('Broken\nreply') })
  expect(err).toHaveBeenCalledOnce()
  expect(err.mock.calls[0][0].trim().split('\n')).toHaveLength(1)
})
