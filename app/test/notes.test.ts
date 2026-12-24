import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore, type Meeting, type Store } from '../src/main/store'
import { hookNotes, NOTES_MAX } from '../src/main/notes'
import { createQueue } from '../src/main/notes/queue'
import { gistPrompt } from '../src/main/notes/gist'
import { FOLLOW_UP_HEAD, transcriptText, type Llm } from '../src/main/notes/enhance'
import type { NoteView } from '../src/shared/types'
import { NotesAiError } from '../src/main/notesAi/error'
import { attendeeMembership, matchingEmailAttendee } from '../src/shared/people'

const dirs: string[] = []
const stores: Store[] = []
const hooks: ReturnType<typeof hookNotes>[] = []
afterEach(async () => {
  await Promise.all(hooks.splice(0).map(notes => notes.stopGists()))
  stores.splice(0).forEach((s) => s.close())
  dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }))
})
const wait = (ms = 5) => new Promise((r) => setTimeout(r, ms))
/** stops the meeting as the store has it now (setup's own stop sends the row it was made with) */
const stopsOf = (s: { store: Store; m: Meeting; stopWith: (m: Meeting) => void }) => s.stopWith(s.store.meeting(s.m.id)!)
/** waits for what an assertion needs, up to 5 s: a fixed sleep was too short on a slow Windows runner */
const until = (check: () => void) => vi.waitFor(check, { timeout: 5000, interval: 10 })

function setup(o: { source?: string; summaryLanguage?: () => string; me?: string; named?: () => Promise<void>; namesWaitMs?: number; voiced?: (id: string) => Promise<void>; earlier?: Parameters<typeof hookNotes>[0]['earlier']; reply?: string | ((prompt: string) => string); during?: () => void; load?: Promise<void>; title?: string; recording?: () => boolean; smallMac?: boolean; needsLoad?: boolean; backlogMs?: () => number; dictating?: () => boolean } = {}) {
  const d = mkdtempSync(join(tmpdir(), 'yogurt-notes-'))
  dirs.push(d)
  const store = openStore(join(d, 'yogurt.db'))
  stores.push(store)
  const m = store.createMeeting({ source: o.source, title: o.title ?? 'Sync', startedAt: 1, endedAt: 2, eventId: null, app: null, attendees: [], state: 'stopped' })
  store.addSegments([{ meetingId: m.id, track: 'them', startMs: 0, endMs: 1000, text: 'We ship Tuesday.', speaker: 'Priya Nair' }])
  store.setNotes(m.id, { mine: '- ship tuesday' })
  let transcribed!: () => void
  const transcript = new Promise<void>((r) => { transcribed = r })
  const stops: Array<(m: Meeting) => void> = []
  const sent: NoteView[] = []
  const prompts: string[] = []
  const changed: string[] = []
  const signals: AbortSignal[] = []
  const llm: Llm = {
    contextSize: 32_000, count: async (xs) => xs.map((x) => x.length),
    // the next-steps pass after the notes (its own tests are in enhance.test.ts) finds nothing here
    chat: async (prompt, onToken) => { if (prompt.startsWith(FOLLOW_UP_HEAD)) return 'NONE'; prompts.push(prompt); o.during?.(); const r = typeof o.reply === 'function' ? o.reply(prompt) : o.reply ?? '## Plan\n- We ship Tuesday\n## Next steps\n- **Ann:** Send it.'; onToken(r); return r },
  }
  const queue = createQueue({ recording: o.recording ?? (() => false), smallMac: o.smallMac ?? false, dictating: o.dictating, backlogMs: o.backlogMs, heldAfterMs: 30 })
  const heldChanged: string[] = []
  const notes = hookNotes({
    // Short lines have their own fake-engine coverage; this stand-in answers summaries and titles.
    store, queue, model: { llm: async (signal) => { if (signal) signals.push(signal); await o.load; return { ...llm, chat: (prompt, token, options) => prompt.startsWith(gistPrompt) ? Promise.resolve('NONE') : llm.chat(prompt, token, options) } }, needsLoad: () => !!o.needsLoad },
    transcribed: () => transcript, named: o.named, namesWaitMs: o.namesWaitMs, voiced: o.voiced, earlier: o.earlier, language: () => 'spanish', summaryLanguage: o.summaryLanguage,
    onStop: (fn) => stops.push(fn), send: (v) => sent.push(v), changed: (id) => changed.push(id), heldChanged: (id) => heldChanged.push(id), peopleRewriteMs: 30, me: () => o.me ?? '',
  })
  hooks.push(notes)
  return { store, m, notes, sent, prompts, changed, heldChanged, queue, llm, signals, stop: () => stops.forEach((f) => f(m)), stopWith: (now: Meeting) => stops.forEach((f) => f(now)), transcribed }
}

describe('hookNotes', () => {
  it('refreshes the list when post-recording transcription becomes a queued summary', async () => {
    let release!: () => void
    const s = setup({ needsLoad: true, load: new Promise<void>(resolve => { release = resolve }) })
    s.stop()
    expect(s.notes.busy()).toBe(true)
    expect(s.notes.status(s.m.id)).toBe('transcribing')
    expect(s.changed).toHaveLength(1)
    s.transcribed()
    await until(() => expect(s.notes.status(s.m.id)).toBe('waiting'))
    expect(s.changed).toHaveLength(2)
    release(); await s.notes.written(s.m.id)
    expect(s.notes.busy()).toBe(false)
    expect(s.notes.status(s.m.id)).toBeUndefined()
    expect(s.changed).toHaveLength(4)
  })

  it('refreshes list status on waiting, writing and completion, without refreshing for every draft', async () => {
    const s = setup()
    let token!: (text: string) => void, finish!: () => void
    s.llm.chat = async (prompt, onToken) => {
      if (prompt.startsWith(FOLLOW_UP_HEAD)) return 'NONE'
      token = onToken
      onToken('## Plan\n')
      await new Promise<void>(resolve => { finish = resolve })
      return '## Plan\n- Ship Tuesday.\n## Next steps\n- **Mina:** Ship Tuesday.'
    }
    const run = s.notes.writeAgain(s.m.id)
    expect(s.notes.status(s.m.id)).toBe('waiting')
    expect(s.changed).toHaveLength(1)
    await until(() => expect(s.notes.status(s.m.id)).toBe('writing'))
    expect(s.changed).toHaveLength(2)
    token('- Ship Tuesday.')
    await until(() => expect(s.notes.view(s.m.id).draft).toContain('Ship Tuesday'))
    expect(s.changed).toHaveLength(2)
    finish(); await run
    expect(s.notes.status(s.m.id)).toBeUndefined()
    expect(s.changed).toHaveLength(3)
    // Rewriting an already-done meeting must also clear its working status in the list.
    s.llm.chat = async (_prompt, onToken) => { onToken('## Plan\n- Ship Friday.'); return '## Plan\n- Ship Friday.\n## Next steps\n- **Mina:** Ship Friday.' }
    await s.notes.writeAgain(s.m.id)
    expect(s.notes.status(s.m.id)).toBeUndefined()
    expect(s.changed).toHaveLength(6)
  })

  it('refreshes a failed summary and clears it when recording resumes', async () => {
    const s = setup({ reply: () => { throw new Error('synthetic failure') } })
    await s.notes.writeAgain(s.m.id)
    expect(s.notes.status(s.m.id)).toBe('failed')
    expect(s.changed).toHaveLength(2)
    const resume = s.notes.suspendForResume(s.m.id)
    await resume.settled
    expect(s.notes.status(s.m.id)).toBeUndefined()
    expect(s.changed).toHaveLength(3)
    resume.release(false)
  })

  it('waits for an imported transcript before recovery or a manual rewrite creates notes', async () => {
    const s = setup({ source: 'audio-file' })
    s.store.updateMeeting(s.m.id, { transcriptionPending: true })
    s.transcribed()
    s.notes.recover()
    await s.notes.writeAgain(s.m.id)
    await wait()
    expect(s.prompts).toEqual([])
    s.store.updateMeeting(s.m.id, { transcriptionPending: false })
    await s.notes.writeAgain(s.m.id)
    expect(s.prompts.length).toBeGreaterThan(0)
  })
  it('a manual stop invalidates a pending transcript without restarting on recovery', async () => {
    const s = setup()
    s.stop()
    const pending = s.notes.written(s.m.id)
    await s.notes.stop(s.m.id)
    expect(s.notes.view(s.m.id)).toMatchObject({ status: 'stopped', draft: '', enhanced: null })
    s.transcribed(); await pending
    s.notes.recover(); await wait()
    expect(s.prompts).toEqual([])
    expect(s.store.meeting(s.m.id)?.state).toBe('done')
    await s.notes.writeAgain(s.m.id)
    expect(s.notes.view(s.m.id).status).toBe('done')
  })

  it.each([true, false])('Stop during resumed voices reports whether a summary was cancelled (summary requested: %s)', async requested => {
    const s = setup()
    const info = vi.spyOn(console, 'info')
    try {
      let release!: () => void
      const voices = new Promise<void>(resolve => { release = resolve })
      const finished = s.notes.finishOff(s.m.id, voices, requested ? {} : undefined)
      await s.notes.stop(s.m.id)
      release()
      await finished
      expect(s.prompts).toEqual([])
      expect(s.notes.view(s.m.id).status).toBe('stopped')
      expect(info).toHaveBeenCalledWith('NOTES', `stop meeting=${s.m.id} by=user tail=done voices=cancelled summary=${requested ? 'cancelled' : 'not-requested'}`)
    } finally { info.mockRestore() }
  })

  it('stops a queued summary without deleting the meeting or preventing a later retry', async () => {
    let recording = true
    const s = setup({ recording: () => recording, smallMac: true })
    const run = s.notes.writeAgain(s.m.id)
    await s.notes.stop(s.m.id); await run
    recording = false; s.queue.recordingChanged()
    expect(s.prompts).toEqual([])
    expect(s.notes.view(s.m.id).status).toBe('stopped')
    await s.notes.writeAgain(s.m.id)
    expect(s.notes.view(s.m.id).status).toBe('done')
  })

  it('aborts model loading and never starts generation after the load settles', async () => {
    let release!: () => void
    const s = setup({ needsLoad: true, load: new Promise<void>(resolve => { release = resolve }) })
    const run = s.notes.writeAgain(s.m.id)
    expect(s.notes.view(s.m.id).step).toBe('loading')
    expect(s.signals).toHaveLength(1)
    const stopped = s.notes.stop(s.m.id)
    expect(s.signals[0].aborted).toBe(true)
    release(); await stopped; await run
    expect(s.prompts).toEqual([])
    expect(s.notes.view(s.m.id)).toMatchObject({ status: 'stopped', enhanced: null, draft: '' })
  })

  it('a retry waits for the stopped generation to release the model', async () => {
    const s = setup()
    let finish!: () => void
    const chat = vi.spyOn(s.llm, 'chat').mockImplementationOnce(async (_prompt, token) => {
      token('Partial')
      await new Promise<void>(resolve => { finish = resolve })
      return 'Abandoned text'
    })
    const run = s.notes.writeAgain(s.m.id)
    await vi.waitFor(() => expect(s.notes.view(s.m.id).status).toBe('writing'))
    const stopped = s.notes.stop(s.m.id), retry = s.notes.writeAgain(s.m.id)
    await wait()
    expect(chat).toHaveBeenCalledTimes(1)
    expect(s.notes.view(s.m.id).status).toBe('stopped')
    finish(); await Promise.all([run, stopped, retry])
    expect(s.notes.view(s.m.id).status).toBe('done')
    expect(s.store.notes(s.m.id).enhanced).not.toContain('Abandoned')
  })

  it.each([false, true])('stops streaming with no partial save and allows retry, previous summary %s', async previous => {
    const s = setup()
    if (previous) {
      s.store.setNotes(s.m.id, { enhanced: 'Keep this exact summary.\n', edited: true })
      s.store.setWrittenWith(s.m.id, 'previous people')
    }
    const before = s.store.notes(s.m.id), people = s.store.writtenWith(s.m.id)
    let finish!: () => void
    const chat = vi.spyOn(s.llm, 'chat').mockImplementationOnce(async (_prompt, token) => {
      token('## Partial summary\n')
      await new Promise<void>(resolve => { finish = resolve })
      // Engines may deliver a final queued token after receiving abort.
      token('Late token')
      return '## Partial summary\nLate token'
    })
    const run = s.notes.writeAgain(s.m.id)
    await vi.waitFor(() => expect(s.notes.view(s.m.id).status).toBe('writing'))
    const stopped = s.notes.stop(s.m.id)
    expect(s.signals[0].aborted).toBe(true)
    expect(chat).toHaveBeenCalledTimes(1)
    const afterStop = s.sent.length
    finish(); await stopped; await run
    expect(s.store.notes(s.m.id)).toEqual(before)
    expect(s.store.writtenWith(s.m.id)).toBe(people)
    expect(s.sent.slice(afterStop).some(v => v.draft.includes('Late token'))).toBe(false)
    await s.notes.writeAgain(s.m.id)
    expect(s.notes.view(s.m.id).status).toBe('done')
    expect(s.store.notes(s.m.id).enhanced).not.toContain('Late token')
    expect(s.store.notes(s.m.id).mine).toBe(before.mine)
  })

  it('shows reused parts in the live note only until the rewrite starts, even without a streaming draft', async () => {
    const s = setup({ earlier: () => [{ lines: ['Priya Nair: We ship Tuesday.'], summary: '### Schedule\n- Tuesday' }] })
    const id = s.m.id, saved = '## Plan\n- Ship Tuesday.'
    s.notes.setEnhanced(id, saved)
    s.store.addSegments([{ meetingId: id, track: 'me', startMs: 9000, endMs: 12_000, text: 'Review on Monday.', speaker: 'me' }])
    const replies = ['### Review\n- Monday', 'ALL', '## Plan\n- Review Monday and ship Tuesday.']
    const views: NoteView[] = []
    s.llm.chat = async () => { views.push(s.notes.view(id)); return replies.shift()! }
    await s.notes.writeAgain(id, 'Add the review date')
    const reading = { current: 2, parts: [
      { startMs: 0, endMs: 1000, name: 'Schedule' }, { startMs: 9000, endMs: 12_000 },
    ] }
    expect(views.map(v => v.reading)).toEqual([reading, undefined, undefined])
    expect(s.sent.filter(v => v.reading).map(v => v.reading)).toEqual(['transcript', reading])
    expect(views.every(v => v.enhanced === saved && !v.draft)).toBe(true)
    expect(s.notes.view(id).reading).toBeUndefined()
    expect(s.store.notes(id)).toEqual({ summaryModel: null, summarizedAt: expect.any(Number), mine: '- ship tuesday', edited: true, enhanced: '## Plan\n- Review Monday and ship Tuesday.' })
  })

  it('goes straight to writing when earlier notes already cover every part', async () => {
    const lines: string[] = []
    const s = setup({ earlier: () => [{ lines, summary: '### Schedule\n- Tuesday' }] })
    const id = s.m.id
    lines.push(...transcriptText(s.store.segments(id)).split('\n'))
    const requests: NoteView[] = []
    s.llm.chat = async () => {
      requests.push(s.notes.view(id))
      return '## Schedule\n- **You:** Confirm Tuesday.'
    }
    await s.notes.writeAgain(id)
    expect(requests[0]).toMatchObject({ status: 'writing', draft: '' })
    expect(requests[0].reading).toBeUndefined()
    expect(s.sent.some(v => typeof v.reading === 'object')).toBe(false)
  })

  it('revises the saved edit and leaves the other blocks and their spacing alone', async () => {
    const replies = ['4', '- Ship Tuesday.']
    const views: NoteView[] = []
    const s = setup({ reply: () => replies.shift()!, during: () => { views.push(s.notes.view(s.m.id)) } })
    const first = '## Plan\r\n- Ship Tuesday  \r\n\r\n'
    const last = '## Next steps\n- **You:** <mine>Check the final copy.</mine>\n'
    s.notes.setEnhanced(s.m.id, first + '## Timing\n- My edited date.\n\n' + last)
    await s.notes.writeAgain(s.m.id, '  Correct the date in Timing  ')
    expect(views.map(v => v.reading)).toEqual(['transcript', undefined])
    expect(s.sent.every(v => !v.draft)).toBe(true)
    expect(s.prompts).toHaveLength(2)
    expect(s.prompts[0]).toContain('We ship Tuesday.')
    expect(s.prompts[0]).toContain('- ship tuesday')
    expect(s.prompts[0]).toContain('- My edited date.')
    expect(s.prompts[0]).toContain('Check the final copy.')
    expect(s.prompts[0]).toContain('"Correct the date in Timing"')
    expect(s.prompts[0]).toContain('Keep everything else word for word')
    expect(s.store.notes(s.m.id)).toEqual({ summaryModel: null, summarizedAt: expect.any(Number), mine: '- ship tuesday', enhanced: first + '## Timing\n- Ship Tuesday.\n\n' + last, edited: true })
    expect(s.store.meeting(s.m.id)?.title).toBe(s.m.title)
    expect(s.notes.view(s.m.id).status).toBe('done')
  })

  it('keeps the saved summary and ignores a late revision after Stop', async () => {
    const s = setup()
    const enhanced = '## Plan\n- Keep this.\n- And this.\n- Another point.\n'
    s.notes.setEnhanced(s.m.id, enhanced)
    let finish!: () => void
    const chat = vi.spyOn(s.llm, 'chat').mockResolvedValueOnce('2, 3').mockResolvedValueOnce('- First change.').mockImplementationOnce(async (_, token) => {
      token('- Partial')
      await new Promise<void>(resolve => { finish = resolve })
      token(' change.')
      return '- Partial change.'
    })
    const run = s.notes.writeAgain(s.m.id, 'Shorten the first two bullets')
    await until(() => expect(chat).toHaveBeenCalledTimes(3))
    expect(s.notes.view(s.m.id)).toMatchObject({ status: 'writing', enhanced, draft: '' })
    const stopped = s.notes.stop(s.m.id)
    finish(); await stopped; await run
    expect(chat).toHaveBeenCalledTimes(3)
    expect(s.sent.every(v => !v.draft)).toBe(true)
    expect(s.notes.view(s.m.id)).toMatchObject({ status: 'stopped', enhanced, edited: true })
    expect(s.store.notes(s.m.id)).toMatchObject({ enhanced, edited: true })
  })

  it('keeps the saved text and the pending edit when the person edits during a revision', async () => {
    const s = setup()
    const enhanced = '## Plan\n- Original.'
    s.notes.setEnhanced(s.m.id, enhanced)
    vi.spyOn(s.llm, 'chat').mockResolvedValueOnce('2').mockImplementationOnce(async () => {
      s.notes.setEnhanced(s.m.id, 'Concurrent edit.')
      return '- Replacement.'
    })
    await s.notes.writeAgain(s.m.id, 'Clarify the plan')
    expect(s.store.notes(s.m.id)).toMatchObject({ enhanced, edited: true })
    expect(s.notes.view(s.m.id)).toMatchObject({ status: 'failed', enhanced: 'Concurrent edit.', edited: true })
    expect(s.notes.retryDrafts(s.m.id)).toBe(true)
    expect(s.store.notes(s.m.id).enhanced).toBe('Concurrent edit.')
  })

  it('keeps the saved summary when the full rewrite after a failed retry is a refusal', async () => {
    const replies = ['2', '## Wrong kind', '- First.\n- Second.', '## Summary\n- Sorry, I cannot revise these notes.']
    const s = setup({ reply: () => replies.shift()! })
    const enhanced = '## Plan\n- My exact wording.'
    s.notes.setEnhanced(s.m.id, enhanced)
    s.store.setWrittenWith(s.m.id, 'original')
    await s.notes.writeAgain(s.m.id, 'Shorten the plan')
    expect(s.prompts).toHaveLength(4)
    expect(s.notes.view(s.m.id)).toMatchObject({ status: 'failed', draft: '', enhanced, edited: true })
    expect(s.store.notes(s.m.id)).toMatchObject({ enhanced, edited: true })
    expect(s.store.writtenWith(s.m.id)).toBe('original')
  })

  it('can revise a summary when it is the only meeting text left', async () => {
    const replies = ['ALL', '- Final review on Tuesday.']
    const s = setup({ reply: () => replies.shift()! })
    s.store.deleteSegments(s.store.segments(s.m.id).map(x => x.id))
    s.store.setNotes(s.m.id, { mine: '', enhanced: 'The final review is on Tuesday.' })
    await s.notes.writeAgain(s.m.id, 'As bullets')
    expect(s.prompts[0]).toContain('The final review is on Tuesday.')
    expect(s.store.notes(s.m.id).enhanced).toBe('- Final review on Tuesday.')
  })

  it('keeps a rewrite note only in its queued job, never the next regeneration or saved notes', async () => {
    const s = setup()
    await s.notes.writeAgain(s.m.id, 'Use a concise formal tone')
    expect(s.prompts[0]).toContain('Use a concise formal tone')
    expect(JSON.stringify(s.store.notes(s.m.id))).not.toContain('Use a concise formal tone')
    s.prompts.length = 0
    await s.notes.writeAgain(s.m.id)
    expect(s.prompts.length).toBeGreaterThan(0)
    expect(s.prompts.every(prompt => !prompt.includes('Use a concise formal tone'))).toBe(true)
  })

  it.each([true, false])('reports a cold model load before reading (small Mac %s)', async smallMac => {
    let release!: () => void
    const load = new Promise<void>((resolve) => { release = resolve })
    const s = setup({ load, needsLoad: true, smallMac })
    s.stop(); s.transcribed()
    await vi.waitFor(() => expect(s.sent.at(-1)).toMatchObject({ status: 'waiting', step: 'loading' }))
    release(); await s.notes.written(s.m.id)
    expect(s.sent.at(-1)).toMatchObject({ status: 'done' })
    expect(s.sent.at(-1)?.step).toBeUndefined()
  })

  it('never says the model is loading when it is already available', async () => {
    let release!: () => void
    const load = new Promise<void>((resolve) => { release = resolve })
    const s = setup({ load })
    s.stop(); s.transcribed()
    await until(() => expect(s.signals).toHaveLength(1))
    expect(s.sent.at(-1)?.step).toBeUndefined()
    expect(s.sent.some((v) => v.step === 'loading')).toBe(false)
    release(); await s.notes.written(s.m.id)
  })

  it('reports the task ahead of a summary until its turn to load and read', async () => {
    let finish!: () => void, load!: () => void
    const s = setup({ needsLoad: true, load: new Promise<void>(resolve => { load = resolve }) })
    const id = s.m.id
    const other = s.queue.enqueue(() => new Promise<void>(resolve => { finish = resolve }), 'enhance', id)
    const run = s.notes.writeAgain(id)
    expect(s.sent.at(-1)).toMatchObject({ status: 'waiting', step: 'queued' })
    expect(s.notes.view(id).reading).toBeUndefined()
    expect(s.signals).toHaveLength(0)
    finish(); await other
    expect(s.sent.at(-1)).toMatchObject({ status: 'waiting', step: 'loading' })
    load(); await run
    expect(s.sent.find(v => v.reading)?.reading).toBe('transcript')
    expect(s.sent.filter(v => v.step).map(v => v.step)).toEqual(['queued', 'loading'])
    expect(s.notes.view(id).status).toBe('done')
  })

  it('stops a summary behind another task without starting it when the queue clears', async () => {
    const s = setup()
    const id = s.m.id, enhanced = '## Decisions\n- Keep this edit.  \n'
    s.store.setNotes(id, { enhanced, edited: true })
    let finish!: () => void
    const other = s.queue.enqueue(() => new Promise<void>(resolve => { finish = resolve }), 'chat')
    const run = s.notes.writeAgain(id)
    expect(s.notes.view(id).step).toBe('queued')
    await s.notes.stop(id)
    finish(); await Promise.all([other, run])
    expect(s.signals).toHaveLength(0)
    expect(s.notes.view(id)).toMatchObject({ status: 'stopped', draft: '', enhanced, edited: true })
    expect(s.sent.at(-1)?.step).toBeUndefined()
  })

  it('reports a transcription backlog without another job, then the job ahead when transcription catches up', async () => {
    let backlog = 40_000, finish!: () => void
    const s = setup({ backlogMs: () => backlog })
    const id = s.m.id
    const run = s.notes.writeAgain(id)
    expect(s.notes.view(id).step).toBe('backlog')
    const question = s.queue.enqueue(() => new Promise<void>(resolve => { finish = resolve }), 'chat')
    expect(s.notes.view(id).step).toBe('backlog')
    backlog = 0
    s.queue.recordingChanged()
    expect(s.sent.at(-1)?.step).toBe('queued')
    finish(); await Promise.all([run, question])
    expect(s.notes.view(id).status).toBe('done')
    expect(s.sent.find(v => v.reading)?.step).toBeUndefined()
  })

  it('replaces an interrupted draft with the recording hold while the model winds down', async () => {
    let recording = false, finish!: () => void
    const s = setup({ smallMac: true, recording: () => recording })
    const id = s.m.id, enhanced = 'Keep this summary.'
    s.store.setNotes(id, { enhanced, edited: true })
    vi.spyOn(s.llm, 'chat').mockImplementationOnce(async (_prompt, token) => {
      token('Partial')
      await new Promise<void>(resolve => { finish = resolve })
      return 'Abandoned draft'
    })
    const run = s.notes.writeAgain(id)
    await until(() => expect(s.notes.view(id).draft).toBe('Partial'))
    recording = true; s.queue.recordingChanged()
    expect(s.sent.at(-1)).toMatchObject({ status: 'waiting', step: 'recording', draft: '', enhanced })
    const stop = s.notes.stop(id)
    finish(); await Promise.all([stop, run])
    recording = false; s.queue.recordingChanged()
    expect(s.sent.at(-1)).toMatchObject({ status: 'stopped', enhanced, edited: true })
  })

  it('finishes the transcript and identifies speakers before starting the summary', async () => {
    let named!: () => void, voiced!: () => void
    const s = setup({ named: () => new Promise<void>((r) => { named = r }), voiced: () => new Promise<void>((r) => { voiced = r }) })
    const seen = () => s.sent.map((v) => `${v.status}${v.step ? `/${v.step}` : ''}`).filter((x, i, all) => x !== all[i - 1])
    s.stop()
    expect(s.notes.view(s.m.id)).toMatchObject({ status: 'waiting', step: 'transcribing' })
    s.transcribed(); await wait(20)
    named(); await wait(20)
    // the transcript is in and the names too: still telling the voices apart, so still not summarizing
    expect(s.notes.view(s.m.id)).toMatchObject({ status: 'waiting', step: 'transcribing' })
    expect(seen()).toEqual(['waiting/transcribing'])
    expect(s.prompts).toEqual([])
    // voices.forSummary resolves when the pass is done, or at VOICES_WAIT_MS with the pass put behind the summary
    // (voicesPass.test.ts): either way the summary is queued now
    voiced()
    await s.notes.written(s.m.id)
    expect(seen()).toEqual(['waiting/transcribing', 'waiting', 'writing', 'done'])
    expect(s.notes.view(s.m.id).step).toBeUndefined()
  })

  it('a stop during that phase still cancels the summary, and the step goes with it', async () => {
    const s = setup({ voiced: () => new Promise<void>(() => {}) })
    s.stop(); s.transcribed(); await wait(20)
    await s.notes.stop(s.m.id)
    expect(s.notes.view(s.m.id)).toMatchObject({ status: 'stopped' })
    expect(s.notes.view(s.m.id).step).toBeUndefined()
  })

  it('manual summary timing and transcription after the call keep their own timing: no Transcribing step on Stop', async () => {
    for (const patch of [{ summaryManual: true }, { transcriptionDeferred: true, transcriptionPending: true }]) {
      const s = setup()
      s.store.updateMeeting(s.m.id, patch)
      stopsOf(s); s.transcribed(); await wait(20)
      expect(s.sent).toEqual([])
      expect(s.notes.view(s.m.id).status).toBe('idle')
      expect(s.prompts).toEqual([])
    }
    // transcribed after the call: its summary is queued when the transcript is done (index.ts summarize → writeAgain)
    const s = setup()
    s.store.updateMeeting(s.m.id, { transcriptionDeferred: true })
    stopsOf(s); s.transcribed(); await wait(20)
    await s.notes.writeAgain(s.m.id)
    expect(s.sent.map((v) => v.status)).toContain('waiting')
    expect(s.sent.some((v) => v.step)).toBe(false)
    expect(s.notes.view(s.m.id).status).toBe('done')
  })

  it('resume cancels obsolete generation without replacing the prior summary and next Stop writes combined notes', async () => {
    let release!: () => void
    const load = new Promise<void>((resolve) => { release = resolve })
    const s = setup({ load })
    s.store.setNotes(s.m.id, { enhanced: 'Keep the previous summary.', edited: true })
    s.stop(); s.transcribed(); await wait()
    const held = s.notes.suspendForResume(s.m.id)
    release(); await held.settled
    expect(s.store.notes(s.m.id)).toMatchObject({ enhanced: 'Keep the previous summary.', mine: '- ship tuesday' })
    s.store.updateMeeting(s.m.id, { state: 'recording', attendees: [{ name: 'Ann Lee', email: 'ann@zentrik.example' }] }); held.release(false)
    await s.notes.writeAgain(s.m.id)
    expect(s.store.notes(s.m.id).enhanced).toBe('Keep the previous summary.')
    s.store.addSegments([{ meetingId: s.m.id, track: 'me', startMs: 10_000, endMs: 11_000, text: 'More decisions from the resumed session.', speaker: 'me' }])
    s.store.updateMeeting(s.m.id, { state: 'stopped' }); s.stop()
    await s.notes.written(s.m.id)
    expect(s.prompts.at(-1)).toContain('More decisions from the resumed session.')
    expect(s.prompts.at(-1)).toContain('Zentrik')
    expect(s.store.notes(s.m.id).enhanced).toContain('## Plan')
    expect(s.store.notes(s.m.id).mine).toBe('- ship tuesday')
  })

  it('retains the latest failed edit by note and side, then acknowledges only its successful retry', () => {
    const s = setup()
    const write = vi.spyOn(s.store, 'setNotes').mockImplementation(() => { throw new Error('SQLITE_FULL') })
    expect(s.notes.setMine(s.m.id, 'first edit', 1)).toEqual({ revision: 1, status: 'failed', retained: true })
    expect(s.notes.setMine(s.m.id, 'latest exact edit', 2)).toEqual({ revision: 2, status: 'failed', retained: true })
    expect(s.notes.setEnhanced(s.m.id, 'edited enhanced copy', 1)).toEqual({ revision: 1, status: 'failed', retained: true })
    expect(s.notes.view(s.m.id)).toMatchObject({ mine: 'latest exact edit', enhanced: 'edited enhanced copy', edited: true,
      saves: { mine: { revision: 2, status: 'failed' }, enhanced: { revision: 1, status: 'failed' } } })
    // A delayed older request must not replace the latest revision in main either.
    expect(s.notes.setMine(s.m.id, 'older delayed request', 1).status).toBe('failed')
    expect(s.notes.view(s.m.id).mine).toBe('latest exact edit')
    expect(s.notes.pendingDraftId()).toBe(s.m.id)
    write.mockRestore()
    expect(s.notes.retryDrafts()).toBe(true)
    expect(s.store.notes(s.m.id)).toMatchObject({ mine: 'latest exact edit', enhanced: 'edited enhanced copy', edited: true })
    expect(s.notes.pendingDraftId()).toBeUndefined()
    expect(s.notes.view(s.m.id).saves?.mine).toEqual({ revision: 2, status: 'saved' })
  })
  it('My notes from the iPhone save as the next revision and tell an open editor what they replaced', () => {
    const s = setup()
    expect(s.notes.setMine(s.m.id, 'typed on the desktop', 3).status).toBe('saved')
    expect(s.notes.phoneMine(s.m.id, 'typed on the phone')).toEqual({ revision: 4, status: 'saved' })
    expect(s.store.notes(s.m.id).mine).toBe('typed on the phone')
    expect(s.sent.at(-1)).toMatchObject({ mine: 'typed on the phone', mineFrom: 'typed on the desktop', saves: { mine: { revision: 4, status: 'saved' } } })
    // the editor's next edit comes after it
    expect(s.notes.setMine(s.m.id, 'both', 5).status).toBe('saved')
  })
  it('retains an oversized note in full without acknowledging a truncated save, then saves a shorter revision', () => {
    const s = setup(), original = s.store.notes(s.m.id).mine
    const full = 'x'.repeat(NOTES_MAX) + 'IMPORTANT-END-SENTINEL'
    expect(s.notes.setMine(s.m.id, full, 1)).toEqual({ revision: 1, status: 'failed', retained: true, reason: 'too-long' })
    expect(s.notes.view(s.m.id).mine).toBe(full)
    expect(s.notes.view(s.m.id).saves?.mine?.reason).toBe('too-long')
    expect(s.store.notes(s.m.id).mine).toBe(original)
    expect(s.notes.retryDrafts()).toBe(false)
    expect(s.notes.setMine(s.m.id, 'Shorter note with IMPORTANT-END-SENTINEL', 2).status).toBe('saved')
    expect(s.store.notes(s.m.id).mine).toBe('Shorter note with IMPORTANT-END-SENTINEL')
    expect(s.notes.pendingDraftId()).toBeUndefined()
  })
  it('after the transcript is in, writes the notes, marks the person\'s own line, saves them and finishes the meeting', async () => {
    const s = setup()
    s.stop()
    await wait()
    expect(s.notes.view(s.m.id).status).toBe('waiting')
    expect(s.prompts).toEqual([])
    s.transcribed(); await wait(20)
    expect(s.prompts[0]).toContain('Spanish')
    expect(s.prompts[0]).toContain('Priya Nair: We ship Tuesday.')
    expect(s.store.notes(s.m.id).enhanced).toBe('## Plan\n- <mine>We ship Tuesday</mine>\n## Next steps\n- **Ann:** Send it.')
    expect(s.notes.view(s.m.id).status).toBe('done')
    expect(s.store.meeting(s.m.id)!.state).toBe('done')
    expect(s.sent.map((v) => v.status)).toContain('writing')
  })
  it.each([null, '## Previous summary\n- Keep this.\n'])('reads the whole transcript after loading and clears progress on the first words (previous summary %j)', async enhanced => {
    let loaded!: () => void, token!: (text: string) => void, finish!: (text: string) => void
    const s = setup({ load: new Promise<void>((r) => { loaded = r }) })
    const id = s.m.id
    if (enhanced) s.notes.setEnhanced(id, enhanced)
    const saved = s.store.notes(id)
    vi.spyOn(s.llm, 'chat').mockImplementationOnce((_prompt, onToken) => new Promise<string>(resolve => {
      token = onToken
      finish = resolve
    }))
    if (!enhanced) { s.stop(); s.transcribed() }
    const run = enhanced ? s.notes.writeAgain(id) : s.notes.written(id)
    await until(() => expect(s.signals).toHaveLength(1))
    expect(s.notes.view(id).status).toBe('waiting')
    expect(s.sent.some(v => v.reading || v.status === 'writing')).toBe(false)
    loaded()
    await until(() => expect(token).toBeDefined())
    expect(s.notes.view(id)).toMatchObject({ status: 'waiting', reading: 'transcript', enhanced, draft: '' })
    token('## Plan')
    expect(s.notes.view(id)).toMatchObject({ status: 'writing', enhanced, draft: '## Plan' })
    expect(s.notes.view(id).reading).toBeUndefined()
    expect(s.store.notes(id)).toEqual(saved)
    finish('## Plan\n- Ship Tuesday.\n## Next steps\n- **You:** Send the plan.')
    await run
    expect(s.notes.view(id).status).toBe('done')
    expect(s.notes.view(id).reading).toBeUndefined()
  })
  it('reads typed notes when there is no transcript', async () => {
    const s = setup()
    s.store.deleteSegments(s.store.segments(s.m.id).map(x => x.id))
    await s.notes.writeAgain(s.m.id)
    expect(s.sent.filter(v => v.reading).map(v => v.reading)).toEqual(['notes'])
    expect(s.notes.view(s.m.id).status).toBe('done')
  })
  it('waits for the names from the call before it writes, and writes with them', async () => {
    let named!: () => void
    const s = setup({ named: () => new Promise<void>((r) => { named = r }) })
    s.stop(); s.transcribed(); await wait(20)
    expect(s.prompts).toEqual([])
    s.store.setSegmentSpeakers([{ id: s.store.segments(s.m.id)[0].id, speaker: 'Ann Lee' }])
    named(); await wait(20)
    expect(s.prompts[0]).toContain('Ann Lee: We ship Tuesday.')
  })
  it('names that never come hold the notes back only so long', async () => {
    const s = setup({ named: () => new Promise(() => {}), namesWaitMs: 30 })
    s.stop(); s.transcribed()
    await wait(10)
    expect(s.prompts).toEqual([])
    await until(() => expect(s.store.notes(s.m.id).enhanced).not.toBeNull())
  })
  it('the voices are told apart before the notes are written, after the names from the call', async () => {
    const order: string[] = []
    let voiced!: () => void
    const s = setup({ named: async () => { order.push('named') }, voiced: (id) => { order.push(`voices ${id === s.m.id}`); return new Promise<void>((r) => { voiced = r }) } })
    s.stop(); s.transcribed()
    await until(() => expect(order).toEqual(['named', 'voices true']))
    await wait(20)
    expect(s.prompts).toEqual([])
    voiced()
    await until(() => expect(s.store.notes(s.m.id).enhanced).not.toBeNull())
  })
  it('a voice pass that fails never fails the notes', async () => {
    const s = setup({ voiced: () => Promise.reject(new Error('the voices process ended')) })
    s.stop(); s.transcribed()
    await until(() => expect(s.store.notes(s.m.id).enhanced).not.toBeNull())
    expect(s.notes.view(s.m.id).status).toBe('done')
  })
  it('a voice pass that throws before it starts never fails the notes either', async () => {
    const s = setup({ voiced: () => { throw new Error('no worker') } })
    s.stop(); s.transcribed()
    await until(() => expect(s.store.notes(s.m.id).enhanced).not.toBeNull())
  })
  it('a meeting whose summary is written by hand asks for no voices here (they are told apart on their own)', async () => {
    const voiced = vi.fn(async () => {})
    const s = setup({ voiced })
    s.store.updateMeeting(s.m.id, { summaryManual: true })
    stopsOf(s)
    s.transcribed(); await wait(20)
    expect(voiced).not.toHaveBeenCalled()
  })
  it('edits to the enhanced notes are saved and marked as edited; writing again clears that', async () => {
    const s = setup()
    s.stop(); s.transcribed(); await wait(20)
    s.notes.setEnhanced(s.m.id, '## Mine')
    expect(s.store.notes(s.m.id)).toMatchObject({ enhanced: '## Mine', edited: true })
    await s.notes.writeAgain(s.m.id)
    expect(s.store.notes(s.m.id)).toMatchObject({ enhanced: '## Plan\n- <mine>We ship Tuesday</mine>\n## Next steps\n- **Ann:** Send it.', edited: false })
  })
  it('a failed rewrite retains the previous edited Enhanced text; a later successful retry replaces it', async () => {
    let failing = true
    const s = setup({ reply: () => { if (failing) throw new Error('model unavailable'); return '## Recovered\n- The new version.' } })
    s.notes.setEnhanced(s.m.id, '## Kept\n- My exact edited decision.')
    s.transcribed()
    await s.notes.writeAgain(s.m.id)
    expect(s.notes.view(s.m.id)).toMatchObject({ status: 'failed', enhanced: '## Kept\n- My exact edited decision.', edited: true })
    expect(s.store.notes(s.m.id).enhanced).toBe('## Kept\n- My exact edited decision.')
    failing = false
    await s.notes.writeAgain(s.m.id)
    expect(s.notes.view(s.m.id)).toMatchObject({ status: 'done', edited: false })
    expect(s.notes.view(s.m.id).enhanced).toContain('## Recovered\n- The new version.')
    expect(s.notes.view(s.m.id).enhanced).not.toContain('My exact edited decision.')
  })
  it('a first-generation failure has no previous Enhanced result and can retry', async () => {
    let failing = true
    const s = setup({ reply: () => { if (failing) throw new Error('model unavailable'); return '## Recovered\n- First successful notes.' } })
    s.transcribed()
    await s.notes.writeAgain(s.m.id)
    expect(s.notes.view(s.m.id)).toMatchObject({ status: 'failed', enhanced: null })
    failing = false
    await s.notes.writeAgain(s.m.id)
    expect(s.notes.view(s.m.id)).toMatchObject({ status: 'done' })
    expect(s.notes.view(s.m.id).enhanced).toContain('## Recovered\n- First successful notes.')
  })
  it('a note written by the local backup because the chosen AI couldn’t be reached says so quietly, until written again', async () => {
    const s = setup()
    s.transcribed()
    s.llm.fallback = () => 'Written on this Mac because Claude couldn’t be reached.'
    await s.notes.writeAgain(s.m.id)
    expect(s.notes.view(s.m.id)).toMatchObject({ status: 'done', fallback: 'Written on this Mac because Claude couldn’t be reached.' })
    delete s.llm.fallback
    await s.notes.writeAgain(s.m.id)
    expect(s.notes.view(s.m.id).fallback).toBeUndefined()
  })
  it('another AI that fails says why on the note, until the next try', async () => {
    let failing = true
    const s = setup({ reply: () => { if (failing) throw new NotesAiError('Yogurt couldn’t reach Ollama. Check that it’s running.'); return '## Plan\n- Ship.' } })
    s.transcribed()
    await s.notes.writeAgain(s.m.id)
    expect(s.notes.view(s.m.id)).toMatchObject({ status: 'failed', error: 'Yogurt couldn’t reach Ollama. Check that it’s running.' })
    failing = false
    await s.notes.writeAgain(s.m.id)
    expect(s.notes.view(s.m.id).error).toBeUndefined()
    // anything else keeps the plain "couldn't generate" with no reason
    s.llm.chat = async () => { throw new Error('engine crashed') }
    await s.notes.writeAgain(s.m.id)
    expect(s.notes.view(s.m.id)).toMatchObject({ status: 'failed' })
    expect(s.notes.view(s.m.id).error).toBeUndefined()
  })
  it('after a restart, Write again still writes in the meeting\'s language, saved on the meeting', async () => {
    const s = setup()
    s.store.updateMeeting(s.m.id, { language: 'spanish' })
    s.store.setNotes(s.m.id, { enhanced: '## Old' })
    // a fresh start: nothing in memory knows the language
    const prompts: string[] = []
    const notes = hookNotes({
      store: s.store, queue: createQueue({ recording: () => false, smallMac: false }),
      model: { llm: async () => ({ contextSize: 32_000, count: async (xs) => xs.map((x) => x.length), chat: async (p) => { if (p.startsWith(FOLLOW_UP_HEAD)) return 'NONE'; prompts.push(p); return '## Plan\n- **Ann:** x' } }) },
      transcribed: async () => {}, language: () => null,
      onStop: () => {}, send: () => {}, changed: () => {},
    })
    await notes.writeAgain(s.m.id)
    expect(prompts[0]).toContain('Write in Spanish')
  })
  it('at launch, writes the notes a quit left unwritten', async () => {
    const s = setup()
    s.notes.recover()
    await until(() => expect(s.store.notes(s.m.id).enhanced).not.toBeNull())
  })
  it('notes edited while the rewrite was being written keep the edit', async () => {
    // eslint-disable-next-line prefer-const
    let s: ReturnType<typeof setup>
    s = setup({ during: () => { if (s.prompts.length === 2) s.notes.setEnhanced(s.m.id, '## Edited') } })
    s.stop(); s.transcribed(); await until(() => expect(s.store.notes(s.m.id).enhanced).not.toBeNull())
    s.store.updateMeeting(s.m.id, { attendees: [{ name: 'Ann Lee', email: null }] })
    s.notes.applyPeople(s.m.id)
    await until(() => expect(s.prompts).toHaveLength(2))
    expect(s.store.notes(s.m.id)).toMatchObject({ enhanced: '## Edited', edited: true })
  })
  it('an open note that kept its unsaved edits over the rewrite: the people still count as changed', async () => {
    const s = setup()
    s.stop(); s.transcribed(); await until(() => expect(s.store.notes(s.m.id).enhanced).not.toBeNull())
    s.store.updateMeeting(s.m.id, { attendees: [{ name: 'Ann Lee', email: null }] })
    s.notes.applyPeople(s.m.id)
    await until(() => expect(s.prompts).toHaveLength(2))
    expect(s.notes.view(s.m.id).peopleChanged).toBe(false)
    s.notes.keptEdits(s.m.id)
    s.notes.setEnhanced(s.m.id, '## Theirs, from before')
    expect(s.notes.view(s.m.id).peopleChanged).toBe(true)
  })
  it('people that change while the rewrite is written: written once more after it', async () => {
    let s: ReturnType<typeof setup>
    const people = (...names: string[]) => s.store.updateMeeting(s.m.id, { attendees: names.map((name) => ({ name, email: null })) })
    // eslint-disable-next-line prefer-const
    s = setup({ during: () => { if (s.prompts.length === 2) { people('Ann Lee', 'Bo Park'); s.notes.applyPeople(s.m.id) } } })
    s.stop(); s.transcribed(); await until(() => expect(s.store.notes(s.m.id).enhanced).not.toBeNull())
    people('Ann Lee')
    s.notes.applyPeople(s.m.id)
    await until(() => expect(s.prompts).toHaveLength(3))
    expect(s.prompts[2]).toContain('Bo Park')
    expect(s.notes.view(s.m.id).peopleChanged).toBe(false)
  })
  it('people seen in the call after the notes were written (names from the call) get unedited notes written again too', async () => {
    const reply = (prompt: string) => `## Plan\n- ${prompt.includes('Cy Dao') ? 'Cy' : 'Someone'} ships Tuesday\n## Next steps\n- **You:** Ship`
    const s = setup({ reply })
    s.stop(); s.transcribed(); await until(() => expect(s.store.notes(s.m.id).enhanced).not.toBeNull())
    // what callNames does after the meeting: the attendees grow, then the notes hear of it
    s.store.updateMeeting(s.m.id, { attendees: [{ name: 'Cy Dao', email: null }] })
    s.notes.applyPeople(s.m.id)
    await until(() => expect(s.store.notes(s.m.id).enhanced).toContain('Cy ships'))
  })
  it('people added or removed after the notes were written: unedited notes are written again with them', async () => {
    const reply = (prompt: string) => `## Plan\n- ${prompt.includes('Maya Chen') ? 'Maya' : 'Someone'} ships Tuesday\n## Next steps\n- **You:** Ship`
    const s = setup({ reply })
    s.stop(); s.transcribed(); await wait(20)
    expect(s.store.notes(s.m.id).enhanced).toContain('Someone ships')
    s.store.updateMeeting(s.m.id, { attendees: [{ name: 'Maya Chen', email: null }] })
    s.notes.applyPeople(s.m.id)
    // being written again on their own: no "write again?" hint meanwhile
    expect(s.notes.view(s.m.id).peopleChanged).toBe(false)
    expect(s.sent.at(-1)?.peopleChanged).toBe(false)
    await until(() => expect(s.prompts).toHaveLength(2))
    expect(s.store.notes(s.m.id).enhanced).toContain('Maya ships')
    expect(s.notes.view(s.m.id).peopleChanged).toBe(false)
  })
  it('people changed on edited notes: nothing is written, the hint shows', async () => {
    const s = setup()
    s.stop(); s.transcribed(); await wait(20)
    s.notes.setEnhanced(s.m.id, '## Mine now')
    s.store.updateMeeting(s.m.id, { attendees: [{ name: 'Maya Chen', email: null }] })
    s.notes.applyPeople(s.m.id)
    await wait(120)
    expect(s.prompts).toHaveLength(1)
    expect(s.notes.view(s.m.id).peopleChanged).toBe(true)
  })
  it('dismisses only the attendee change that was shown and remembers it after reopening', () => {
    const s = setup(), id = s.m.id, ann = { name: 'Ann Lee', email: null }
    const baseline = attendeeMembership([]), membership = attendeeMembership([ann])
    s.store.setNotes(id, { enhanced: 'My summary', edited: true })
    s.store.setWrittenWith(id, baseline)
    s.store.updateMeeting(id, { attendees: [ann] })
    expect(s.notes.view(id).peopleChanged).toBe(true)
    s.notes.dismissPeopleChange(id, membership)
    expect(s.sent.at(-1)).toMatchObject({ peopleChanged: false, enhanced: 'My summary', edited: true })
    expect(s.store.writtenWith(id)).toBe(baseline)

    const reopened = openStore(s.store.db.location()!)
    stores.push(reopened)
    const notes = hookNotes({ store: reopened, queue: s.queue, model: { llm: async () => s.llm },
      transcribed: async () => {}, language: () => null, onStop: () => {}, send: () => {}, changed: () => {} })
    expect(notes.view(id).peopleChanged).toBe(false)
    reopened.renameAttendee(id, 0, 'Annie Lee')
    expect(notes.view(id).peopleChanged).toBe(false)
    reopened.renameAttendee(id, 0, ann.name)
    reopened.updateMeeting(id, { attendees: [ann, { name: ' ANN   lee ', email: null }] })
    expect(notes.view(id).peopleChanged).toBe(false)
    reopened.updateMeeting(id, { attendees: [ann, { name: 'Bo', email: null }] })
    notes.dismissPeopleChange(id, membership)
    expect(notes.view(id).peopleChanged).toBe(true)
    reopened.updateMeeting(id, { attendees: [ann] })
    expect(notes.view(id).peopleChanged).toBe(true)
  })
  it('notes written before Yogurt kept who was there are not marked out of date for their attendees', async () => {
    const s = setup()
    s.store.updateMeeting(s.m.id, { attendees: [{ name: 'Ann Lee', email: null }] })
    s.store.setNotes(s.m.id, { enhanced: '## Old' })
    expect(s.notes.view(s.m.id).peopleChanged).toBe(false)
  })
  it('the same people again: nothing is written', async () => {
    const s = setup()
    s.stop(); s.transcribed(); await wait(20)
    s.notes.applyPeople(s.m.id)
    await wait(80)
    expect(s.prompts).toHaveLength(1)
  })
  it('removing a duplicate from an older note neither shows a hint nor queues a rewrite', async () => {
    const s = setup(), ann = { name: 'Ann Lee', email: null }
    s.store.setNotes(s.m.id, { enhanced: 'Original summary' })
    s.store.setWrittenWith(s.m.id, 'members:["name:Ann  Lee","name:Ann Lee"]')
    s.store.updateMeeting(s.m.id, { attendees: [ann] })
    expect(s.notes.view(s.m.id).peopleChanged).toBe(false)
    s.notes.applyPeople(s.m.id)
    await wait(80)
    expect(s.prompts).toHaveLength(0)
    s.store.setNotes(s.m.id, { edited: true })
    s.store.updateMeeting(s.m.id, { attendees: [] })
    expect(s.notes.view(s.m.id).peopleChanged).toBe(true)
    s.store.updateMeeting(s.m.id, { attendees: [ann, ann] })
    expect(s.notes.view(s.m.id).peopleChanged).toBe(false)
  })
  it('written() resolves once the notes after the meeting are done', async () => {
    const s = setup()
    s.stop()
    let done = false
    void s.notes.written(s.m.id)?.then(() => { done = true })
    await wait()
    expect(done).toBe(false)
    s.transcribed(); await wait(20)
    expect(done).toBe(true)
  })
})

// Model work waits while the person dictates. A meeting whose summary or speakers wait for that says so, in place of a
// status that looks busy, once the dictation has lasted a moment (30 ms here).
describe('while a dictation holds a meeting\'s notes', () => {
  const moment = () => wait(80)
  const dictation = () => {
    const state = { on: false, queue: undefined as ReturnType<typeof createQueue> | undefined }
    return { on: () => state.on, set: (on: boolean) => { state.on = on; state.queue!.dictationChanged() }, of: (queue: ReturnType<typeof createQueue>) => { state.queue = queue } }
  }

  it.each([false, true])('clears an interrupted model request during dictation, then resumes without a stale hold (cold load %s)', async needsLoad => {
    const d = dictation()
    let release!: () => void
    const s = setup({ dictating: d.on, needsLoad, load: new Promise<void>((r) => { release = r }) })
    d.of(s.queue)
    const id = s.m.id
    s.stop(); s.transcribed()
    await until(() => expect(s.signals).toHaveLength(1))
    expect(s.notes.view(id)).toMatchObject({ status: 'waiting' })
    expect(s.notes.view(id).step).toBe(needsLoad ? 'loading' : undefined)
    expect(s.notes.view(id).held).toBeUndefined()

    d.set(true)
    await wait()
    expect(s.notes.view(id).held).toBeUndefined()
    await moment()
    expect(s.notes.view(id)).toMatchObject({ status: 'waiting', held: 'dictation' })
    expect(s.notes.view(id).step).toBeUndefined()
    expect(s.notes.status(id)).toBe('waiting')
    expect(s.notes.held(id)).toBe('dictation')
    expect(s.sent.at(-1)).toMatchObject({ status: 'waiting', held: 'dictation' })
    expect(s.heldChanged).toEqual([id])
    // the stopped job has wound down and waits in the queue: the same
    release(); await wait(20)
    expect(s.notes.view(id)).toMatchObject({ status: 'waiting', held: 'dictation' })

    const before = s.sent.length
    d.set(false)
    expect(s.notes.view(id).held).toBeUndefined()
    expect(s.notes.held(id)).toBeUndefined()
    expect(s.sent.at(-1)).toMatchObject({ status: 'waiting' })
    expect(s.sent.at(-1)!.held).toBeUndefined()
    expect(s.heldChanged).toEqual([id, id])
    await s.notes.written(id)
    await until(() => expect(s.notes.view(id).status).toBe('done'))
    expect(s.sent.slice(before).some((v) => v.held)).toBe(false)
    expect(s.sent.slice(before).some((v) => v.status === 'writing')).toBe(true)
    expect(s.prompts).toHaveLength(1)
    expect(s.heldChanged).toEqual([id, id])
  })

  it('after Stop, the pass that tells the speakers apart is held the same way, then goes on to the summary', async () => {
    const d = dictation()
    const passes: string[] = []
    const s = setup({ dictating: d.on, voiced: (id) => s.queue.enqueue(async (signal) => {
      passes.push('start'); await wait(20); signal.throwIfAborted(); passes.push('done')
    }, 'voices', id) })
    d.of(s.queue)
    const id = s.m.id
    s.stop(); s.transcribed()
    await until(() => expect(passes).toEqual(['start']))
    expect(s.notes.status(id)).toBe('transcribing')
    expect(s.notes.view(id).held).toBeUndefined()

    d.set(true)
    await moment()
    expect(s.notes.view(id)).toMatchObject({ status: 'waiting', step: 'transcribing', held: 'dictation' })
    expect(s.notes.status(id)).toBe('transcribing')
    expect(s.notes.held(id)).toBe('dictation')
    expect(s.sent.at(-1)).toMatchObject({ step: 'transcribing', held: 'dictation' })
    expect(passes).toEqual(['start'])
    expect(s.prompts).toHaveLength(0)

    d.set(false)
    expect(s.notes.view(id)).toMatchObject({ status: 'waiting', step: 'transcribing' })
    expect(s.notes.view(id).held).toBeUndefined()
    expect(s.sent.at(-1)!.held).toBeUndefined()
    await until(() => expect(s.notes.view(id).status).toBe('done'))
    expect(passes).toEqual(['start', 'start', 'done'])
    expect(s.prompts).toHaveLength(1)
    expect(s.heldChanged).toEqual([id, id])
  })

  it('a meeting stopped in the middle of a long dictation is held from the start', async () => {
    const d = dictation()
    const s = setup({ dictating: d.on, voiced: (id) => s.queue.enqueue(async () => {}, 'voices', id) })
    d.of(s.queue)
    d.set(true); await moment()
    s.stop(); s.transcribed()
    await until(() => expect(s.notes.view(s.m.id)).toMatchObject({ step: 'transcribing', held: 'dictation' }))
    d.set(false)
    await until(() => expect(s.notes.view(s.m.id).status).toBe('done'))
    expect(s.sent.at(-1)!.held).toBeUndefined()
  })

  it('a few words dictated change nothing a meeting shows', async () => {
    const d = dictation()
    let release!: () => void
    const s = setup({ dictating: d.on, load: new Promise<void>((r) => { release = r }) })
    d.of(s.queue)
    s.stop(); s.transcribed()
    await until(() => expect(s.signals).toHaveLength(1))
    d.set(true); await wait(); d.set(false)
    release()
    await moment()
    await until(() => expect(s.notes.view(s.m.id).status).toBe('done'))
    expect(s.sent.some((v) => v.held)).toBe(false)
    expect(s.heldChanged).toEqual([])
    expect(s.notes.held(s.m.id)).toBeUndefined()
  })

  it('a summary that waits for a recording to end is not held by the dictation', async () => {
    const d = dictation()
    let recording = true
    const s = setup({ dictating: d.on, smallMac: true, recording: () => recording })
    d.of(s.queue)
    const id = s.m.id
    s.stop(); s.transcribed()
    await until(() => expect(s.notes.status(id)).toBe('waiting'))
    d.set(true); await moment()
    expect(s.notes.view(id)).toMatchObject({ status: 'waiting', step: 'recording' })
    expect(s.notes.view(id).held).toBeUndefined()
    expect(s.sent.some((v) => v.held)).toBe(false)
    expect(s.heldChanged).toEqual([])
    // the recording ends first: only the dictation is in the way now
    recording = false; s.queue.recordingChanged()
    expect(s.notes.view(id)).toMatchObject({ status: 'waiting', held: 'dictation' })
    expect(s.sent.at(-1)?.step).toBeUndefined()
    d.set(false)
    await until(() => expect(s.notes.view(id).status).toBe('done'))
  })

  it('a meeting that shows no status keeps none while its other work is held', async () => {
    const d = dictation()
    const s = setup({ dictating: d.on })
    d.of(s.queue)
    const id = s.m.id
    s.stop(); s.transcribed()
    await s.notes.written(id)
    await until(() => expect(s.notes.view(id).status).toBe('done'))
    const sent = s.sent.length
    d.set(true); await moment()
    const later = s.queue.enqueue(async () => {}, 'enhance', id)
    expect(s.queue.heldByDictation(id, 'enhance')).toBe(true)
    expect(s.notes.view(id).held).toBeUndefined()
    expect(s.notes.held(id)).toBeUndefined()
    d.set(false); await later
    expect(s.sent).toHaveLength(sent)
    expect(s.heldChanged).toEqual([])
  })
})

describe('a title from the notes', () => {
  const reply = (prompt: string) => (/Now give this meeting a title/.test(prompt) ? '"Pricing with Dana"' : '## Purpose\n- Talk pricing\n## Next steps\n- **Ann:** Send it.')
  it('a generic title is replaced once the notes are written, and the windows hear of it', async () => {
    const s = setup({ title: 'Zoom call', reply })
    s.stop(); s.transcribed(); await wait(30)
    expect(s.store.meeting(s.m.id)).toMatchObject({ title: 'Pricing with Dana', titleSource: 'auto' })
    expect(s.changed).toContain(s.m.id)
    expect(s.store.notes(s.m.id).enhanced).not.toContain('Pricing with Dana')
  })
  it('the title never holds the notes back: they are saved and done before it is asked for', async () => {
    let s!: ReturnType<typeof setup>
    const seen: Array<string | null> = []
    s = setup({ title: 'Zoom call', reply: (p) => { if (/Now give this meeting a title/.test(p)) seen.push(s.notes.view(s.m.id).status, s.store.notes(s.m.id).enhanced); return reply(p) } })
    s.stop(); s.transcribed(); await wait(30)
    expect(seen[0]).toBe('done')
    expect(seen[1]).toContain('## Purpose')
  })
  it('a title they typed, or one from the calendar, is never touched, and no title is asked for', async () => {
    for (const source of ['user', 'calendar'] as const) {
      const s = setup({ title: 'Zoom call', reply })
      s.store.updateMeeting(s.m.id, { titleSource: source })
      s.stop(); s.transcribed(); await wait(30)
      expect(s.store.meeting(s.m.id)!.title).toBe('Zoom call')
      expect(s.prompts.some((p) => /Now give this meeting a title/.test(p))).toBe(false)
    }
    // two whole set-ups (a database each) on disk: a busy Linux runner once took past the 5 s default (105 ms here)
  }, 20_000)
  it('renamed while the notes were written: theirs stands', async () => {
    let s!: ReturnType<typeof setup>
    s = setup({ title: 'Zoom call', reply: (p) => { if (/Now give this meeting a title/.test(p)) s.store.updateMeeting(s.m.id, { title: 'Mine', titleSource: 'user' }); return reply(p) } })
    s.stop(); s.transcribed(); await wait(30)
    expect(s.store.meeting(s.m.id)).toMatchObject({ title: 'Mine', titleSource: 'user' })
  })
  it('a title stopped by a recording is asked for again later, and the notes are never written again for it', async () => {
    let recording = false, stopped = false
    let s!: ReturnType<typeof setup>
    s = setup({ title: 'Zoom call', smallMac: true, recording: () => recording, reply: (p) => {
      if (/Now give this meeting a title/.test(p) && !stopped) { stopped = true; recording = true; s.queue.recordingChanged() }
      return reply(p)
    } })
    s.stop(); s.transcribed(); await wait(30)
    expect(s.store.meeting(s.m.id)!.title).toBe('Zoom call')
    recording = false; s.queue.recordingChanged(); await wait(30)
    expect(s.store.meeting(s.m.id)).toMatchObject({ title: 'Pricing with Dana', titleSource: 'auto' })
    expect(s.prompts.filter((p) => !/Now give this meeting a title/.test(p))).toHaveLength(1)
  })
  it('writing the notes again refreshes a title it made', async () => {
    let n = 0
    const s = setup({ title: 'Zoom call', reply: (p) => (/Now give this meeting a title/.test(p) ? `Title ${++n}` : reply(p)) })
    s.stop(); s.transcribed(); await wait(30)
    expect(s.store.meeting(s.m.id)!.title).toBe('Title 1')
    await s.notes.writeAgain(s.m.id); await wait(30)
    expect(s.store.meeting(s.m.id)).toMatchObject({ title: 'Title 2', titleSource: 'auto' })
  })
})

it('filling an email-only attendee name neither shows the change notice nor rewrites the Summary', async () => {
  const s = setup(), email = 'jquill@example.test'
  s.store.updateMeeting(s.m.id, { attendees: [{ name: email, email }] })
  const before = s.store.meeting(s.m.id)!.attendees
  s.store.setNotes(s.m.id, { enhanced: 'Saved summary' })
  s.store.setWrittenWith(s.m.id, attendeeMembership(before))
  const match = matchingEmailAttendee('Jamie Quill', before)!
  s.store.updateMeeting(s.m.id, { attendees: [{ ...match, name: 'Jamie Quill' }] })
  s.notes.applyPeople(s.m.id)
  await wait(60)
  expect(s.notes.view(s.m.id)).toMatchObject({ peopleChanged: false, enhanced: 'Saved summary' })
  expect(s.prompts).toEqual([])
})

it('inline renaming never rewrites a Summary, even while it is being generated', async () => {
  for (const email of [null, 'jamie@northwind.example']) {
    let s: ReturnType<typeof setup>
    s = setup({ during: () => {
      const before = s.store.meeting(s.m.id)!.attendees
      s.store.renameAttendee(s.m.id, 0, 'Jamie Quill')
      s.notes.renamed(s.m.id, before, s.store.meeting(s.m.id)!.attendees)
    } })
    s.store.updateMeeting(s.m.id, { attendees: [{ name: 'jamie', email }] })
    await s.notes.writeAgain(s.m.id)
    s.notes.applyPeople(s.m.id); await wait(150)
    expect(s.notes.view(s.m.id).peopleChanged).toBe(false)
    expect(s.prompts).toHaveLength(1)
  }
})


describe('titles after attendee edits', () => {
  const isTitle = (prompt: string) => prompt.startsWith('Now give this meeting a title')
  const reply = (prompt: string) => isTitle(prompt) ? 'Planning with Guest' : '## Plan\n- **You:** Send the plan.'
  it.each(['auto', 'user', 'calendar', 'imported', 'generic'] as const)('debounces edits and refreshes only an auto title: %s', async titleSource => {
    const s = setup({ reply, me: 'Owner Example' })
    s.store.updateMeeting(s.m.id, { titleSource, state: 'done' })
    s.notes.setEnhanced(s.m.id, 'Keep my exact summary.')
    for (const name of ['Colleague', 'Guest']) {
      s.store.updateMeeting(s.m.id, { attendees: [{ name, email: null }] })
      s.notes.applyPeople(s.m.id)
      await wait(10)
    }
    expect(s.prompts).toEqual([])
    await wait(90)
    expect(s.prompts).toHaveLength(titleSource === 'auto' ? 1 : 0)
    expect(s.store.notes(s.m.id).enhanced).toBe('Keep my exact summary.')
    if (titleSource === 'auto') {
      expect(s.prompts[0]).toContain('["Guest"]')
      expect(s.prompts[0]).toContain('Owner Example')
      expect(s.store.meeting(s.m.id)!.title).toBe('Planning with Guest')
    } else expect(s.store.meeting(s.m.id)!.title).toBe(s.m.title)
  })
  it('an unedited summary refresh asks for only one title', async () => {
    const s = setup({ reply })
    s.store.updateMeeting(s.m.id, { titleSource: 'auto', state: 'done' })
    s.store.setNotes(s.m.id, { enhanced: 'Old summary', edited: false })
    s.store.setWrittenWith(s.m.id, 'members:[]')
    s.store.updateMeeting(s.m.id, { attendees: [{ name: 'Guest', email: null }] })
    s.notes.applyPeople(s.m.id)
    await wait(120)
    expect(s.prompts.filter(isTitle)).toHaveLength(1)
    expect(s.prompts.filter(p => !isTitle(p))).toHaveLength(1)
    expect(s.store.meeting(s.m.id)!.title).toBe('Planning with Guest')
  })
  it('an inline rename refreshes the auto title without rewriting the summary', async () => {
    const s = setup({ reply })
    const before = [{ name: 'Colleague', email: null }], after = [{ name: 'Guest', email: null }]
    s.store.updateMeeting(s.m.id, { titleSource: 'auto', state: 'done', attendees: before })
    s.store.setNotes(s.m.id, { enhanced: 'Keep this summary' })
    s.store.renameAttendee(s.m.id, 0, 'Guest')
    s.notes.renamed(s.m.id, before, after)
    await wait(100)
    expect(s.prompts).toHaveLength(1)
    expect(s.store.notes(s.m.id).enhanced).toBe('Keep this summary')
  })
  it('does not overwrite a title renamed while the model answers', async () => {
    const s = setup({ reply, during: () => s.store.updateMeeting(s.m.id, { title: 'My heading', titleSource: 'user' }) })
    s.store.updateMeeting(s.m.id, { titleSource: 'auto' })
    s.notes.setEnhanced(s.m.id, 'Keep the summary')
    s.notes.applyPeople(s.m.id)
    await wait(100)
    expect(s.store.meeting(s.m.id)!.title).toBe('My heading')
  })
  it('discards a stale attendee answer and asks with the latest people', async () => {
    let changed = false
    const s = setup({ reply, during: () => {
      if (changed) return
      changed = true
      s.store.updateMeeting(s.m.id, { attendees: [{ name: 'Guest', email: null }] })
      s.notes.applyPeople(s.m.id)
    } })
    s.store.updateMeeting(s.m.id, { titleSource: 'auto' })
    s.notes.setEnhanced(s.m.id, 'Keep the summary')
    s.notes.applyPeople(s.m.id)
    // waits for the second ask instead of a fixed 160 ms: a busy Windows runner took longer
    await vi.waitFor(() => expect(s.changed).toHaveLength(1), { timeout: 5000 })
    expect(s.prompts).toHaveLength(2)
    expect(s.prompts[1]).toContain('["Guest"]')
  })
  it('rejects an owner name from the title-only path', async () => {
    const s = setup({ me: 'Owner Example', reply: 'Planning with Owner' })
    s.store.updateMeeting(s.m.id, { titleSource: 'auto' })
    s.notes.setEnhanced(s.m.id, 'Keep the summary')
    s.notes.applyPeople(s.m.id)
    await wait(100)
    expect(s.store.meeting(s.m.id)!.title).toBe(s.m.title)
  })
})


it('still refreshes the auto title when an editor keeps changes over an attendee summary rewrite', async () => {
  let edited = false
  const s = setup({ reply: p => p.startsWith('Now give this meeting a title') ? 'Planning with Guest' : '## Plan\n- **You:** Send it.', during: () => {
    if (edited) return
    edited = true
    s.notes.setEnhanced(s.m.id, 'My retained edit')
  } })
  s.store.updateMeeting(s.m.id, { titleSource: 'auto', state: 'done' })
  s.store.setNotes(s.m.id, { enhanced: 'Old summary', edited: false })
  s.store.setWrittenWith(s.m.id, 'members:[]')
  s.store.updateMeeting(s.m.id, { attendees: [{ name: 'Guest', email: null }] })
  s.notes.applyPeople(s.m.id)
  await wait(120)
  expect(s.store.notes(s.m.id).enhanced).toBe('My retained edit')
  expect(s.store.meeting(s.m.id)!.title).toBe('Planning with Guest')
  expect(s.prompts.filter(p => p.startsWith('Now give this meeting a title'))).toHaveLength(1)
})

it('reads the summary default for each new write without changing saved notes or the meeting language', async () => {
  let language = 'fr'
  const s = setup({ summaryLanguage: () => language, reply: '## Plan\n- **You:** Send the plan.' })
  s.store.updateMeeting(s.m.id, { language: 'es' })
  s.stop(); s.transcribed(); await s.notes.written(s.m.id)
  expect(s.prompts[0]).toContain('By default, write in French')
  const saved = s.store.notes(s.m.id)
  language = 'de'
  expect(s.notes.view(s.m.id).enhanced).toBe(saved.enhanced)
  expect(s.prompts).toHaveLength(1)
  await s.notes.writeAgain(s.m.id)
  expect(s.prompts.at(-1)).toContain('By default, write in German')
  language = ''
  await s.notes.writeAgain(s.m.id)
  expect(s.prompts.at(-1)).toContain('Write in Spanish')
  expect(s.prompts.at(-1)).not.toContain('By default')
  expect(s.store.meeting(s.m.id)?.language).toBe('es')
})

it('a title-only refresh follows the retained summary language when a default is selected', async () => {
  const s = setup({ summaryLanguage: () => 'fr', reply: 'Plan de lancement' })
  s.store.updateMeeting(s.m.id, { titleSource: 'auto', state: 'done', language: 'es' })
  s.notes.setEnhanced(s.m.id, '## Plan\n- Envoyer le plan.')
  s.notes.applyPeople(s.m.id)
  await vi.waitFor(() => expect(s.store.meeting(s.m.id)?.title).toBe('Plan de lancement'))
  expect(s.prompts).toHaveLength(1)
  expect(s.prompts[0]).toContain('title, in the same language as the notes')
  expect(s.prompts[0]).toContain('Envoyer le plan.')
  expect(s.prompts[0]).not.toContain('Spanish')
  expect(s.store.notes(s.m.id).enhanced).toBe('## Plan\n- Envoyer le plan.')
})


it('combines the current summary language with a one-time rewrite note', async () => {
  const replies = ['ALL', '## Plan\n- Enviar el plan.']
  const s = setup({ summaryLanguage: () => 'fr', reply: prompt => prompt.includes('"in Spanish"')
    ? replies.shift()! : '## Plan\n- **You:** Send the plan.' })
  s.stop(); s.transcribed(); await s.notes.written(s.m.id)
  await s.notes.writeAgain(s.m.id, 'in Spanish')
  expect(s.store.notes(s.m.id).enhanced).toBe('## Plan\n- Enviar el plan.')
  expect(s.prompts.at(-1)).toContain('By default, write in French')
  expect(s.prompts.at(-1)).toContain('"in Spanish"')
  expect(s.prompts.at(-1)).toContain('take precedence over the defaults above')
  await s.notes.writeAgain(s.m.id)
  expect(s.prompts.at(-1)).toContain('By default, write in French')
  expect(s.prompts.at(-1)).not.toContain('"in Spanish"')
})

describe('notes replaced from another app (MCP)', () => {
  it("replaces either side without moving the editor's revisions, and the window hears it", () => {
    const s = setup()
    expect(s.notes.setMine(s.m.id, 'typed here', 4).status).toBe('saved')
    const before = s.changed.length
    expect(s.notes.replace(s.m.id, 'mine', 'from Claude')).toBe('saved')
    // the meeting is looked at again (lists, and search by meaning)
    expect(s.changed.slice(before)).toEqual([s.m.id])
    expect(s.sent.at(-1)).toMatchObject({ replaced: { side: 'mine', from: 'typed here' }, saves: { mine: { revision: 4 } } })
    expect(s.notes.replace(s.m.id, 'enhanced', '## From Claude')).toBe('saved')
    expect(s.store.notes(s.m.id)).toEqual({ summaryModel: null, summarizedAt: null, mine: 'from Claude', enhanced: '## From Claude', edited: true })
    expect(s.sent.at(-1)).toMatchObject({ mine: 'from Claude', enhanced: '## From Claude', replaced: { side: 'enhanced', from: '' } })
    // the editor's next revision still saves
    expect(s.notes.setMine(s.m.id, 'typed again', 5).status).toBe('saved')
    expect(s.store.notes(s.m.id).mine).toBe('typed again')
  })
  it('waits for an unsaved edit or a summary being written, and refuses one too long', async () => {
    const s = setup({ load: new Promise(() => {}) })
    vi.spyOn(s.store, 'setNotes').mockImplementationOnce(() => { throw new Error('SQLITE_BUSY') })
    s.notes.setMine(s.m.id, 'unsaved', 1)
    expect(s.notes.replace(s.m.id, 'mine', 'x')).toBe('busy')
    void s.notes.writeAgain(s.m.id)
    await new Promise((r) => setTimeout(r, 10))
    expect(s.notes.replace(s.m.id, 'enhanced', 'x')).toBe('busy')
    expect(s.notes.replace(s.m.id, 'enhanced', 'x'.repeat(NOTES_MAX + 1))).toBe('too-long')
    expect(s.notes.replace('nope', 'mine', 'x')).toBe('failed')
  })
})
