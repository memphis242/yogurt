import { expect, it } from 'vitest'
import { summaryPresentation } from '../src/renderer/src/summaryPresentation'

it('keeps first summaries waiting, then streaming, then editable', () => {
  expect(summaryPresentation({ status: 'waiting', enhanced: null, draft: '' })).toBe('waiting')
  expect(summaryPresentation({ status: 'writing', enhanced: null, draft: '' })).toBe('waiting')
  expect(summaryPresentation({ status: 'writing', enhanced: null, draft: 'Partial' })).toBe('streaming')
  expect(summaryPresentation({ status: 'done', enhanced: 'Complete', draft: '' })).toBe('saved')
  expect(summaryPresentation({ status: 'empty', enhanced: null, draft: '' })).toBe('empty')
  expect(summaryPresentation({ status: 'failed', enhanced: null, draft: '' })).toBe('failed')
  expect(summaryPresentation({ status: 'stopped', enhanced: null, draft: 'Abandoned draft' })).toBe('stopped')
})

it.each(['Previous summary', ''])('uses the same waiting and streaming states with a saved summary (%j)', enhanced => {
  expect(summaryPresentation({ status: 'waiting', enhanced, draft: '' })).toBe('waiting')
  expect(summaryPresentation({ status: 'writing', enhanced, draft: '' })).toBe('waiting')
  expect(summaryPresentation({ status: 'writing', enhanced, draft: '## New heading' })).toBe('streaming')
  expect(summaryPresentation({ status: 'writing', enhanced, draft: '会議' })).toBe('streaming')
})

it('restores the saved editor after failure or stopping, discards abandoned partial drafts', () => {
  for (const status of ['failed', 'done', 'idle', 'empty', 'stopped'] as const) {
    expect(summaryPresentation({ status, enhanced: 'Previous summary', draft: 'Abandoned draft' })).toBe('saved')
  }
  expect(summaryPresentation({ status: 'done', enhanced: 'New saved summary', draft: '' })).toBe('saved')
})

it('hides the first Summary during transcription and keeps a previous result readable', () => {
  const waiting = { status: 'waiting' as const, enhanced: null, draft: '' }
  expect(summaryPresentation(waiting, true)).toBe('hidden')
  expect(summaryPresentation({ ...waiting, status: 'writing', draft: 'Old partial' }, true)).toBe('hidden')
  expect(summaryPresentation({ ...waiting, enhanced: '  ' }, true)).toBe('hidden')
  expect(summaryPresentation({ ...waiting, enhanced: 'Earlier summary' }, true)).toBe('saved')
  expect(summaryPresentation(waiting, false)).toBe('waiting')
  expect(summaryPresentation({ ...waiting, status: 'writing', draft: 'New words' }, false)).toBe('streaming')
})

it('uses model availability for queued summaries and respects transcript and writing phases', async () => {
  const { summaryActivity, summaryActivityLabel } = await import('../src/renderer/src/summaryPresentation')
  const queued = { status: 'waiting' as const }
  expect(summaryActivity(queued, { notesDownloading: true })).toBe('model-download')
  expect(summaryActivity({ ...queued, step: 'loading' }, { notesError: 'offline' })).toBe('model-error')
  expect(summaryActivity({ ...queued, step: 'loading' }, {})).toBe('summarizing')
  expect(summaryActivity(queued, {})).toBe('summarizing')
  expect(summaryActivity({ ...queued, step: 'transcribing' }, { notesError: 'offline' })).toBe('transcribing')
  expect(summaryActivity({ status: 'writing' }, { notesError: 'old error' })).toBe('summarizing')
  for (const status of ['done', 'idle', 'failed', 'stopped', 'empty'] as const) expect(summaryActivity({ status }, { notesDownloading: true })).toBeNull()
  expect(summaryActivityLabel('model-error')).toBe('AI download stopped')
  expect(summaryActivityLabel('summarizing')).toBe('Summarizing…')
})

it('clears the reason once a waiting note starts working', async () => {
  const { summaryHold } = await import('../src/renderer/src/summaryPresentation')
  expect(summaryHold({ status: 'waiting', held: 'dictation' })).toBe('Waiting for dictation to finish')
  expect(summaryHold({ status: 'waiting', step: 'queued' })).toBe('Waiting for another task to finish')
  expect(summaryHold({ status: 'waiting', step: 'loading', held: 'dictation' })).toBeUndefined()
  expect(summaryHold({ status: 'waiting' })).toBeUndefined()
  for (const status of ['writing', 'done', 'idle', 'failed', 'stopped', 'empty'] as const) expect(summaryHold({ status, held: 'dictation' })).toBeUndefined()
  expect(summaryHold()).toBeUndefined()
})
