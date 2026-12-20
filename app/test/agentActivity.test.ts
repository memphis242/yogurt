import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createElement, type ComponentProps } from 'react'
import { jsxDEV } from 'react/jsx-dev-runtime'
import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync } from 'node:fs'
import { AgentActivity, AgentToolCall, AskActionCard } from '../src/renderer/src/components/AgentActivity'
import { agentStepText, recordAgentStep, type AgentStep } from '../src/shared/askAgent'
import type { ConversationTurn } from '../src/shared/types'
import { runAgent, type AgentModel } from '../src/main/library/agent'
import type { AskTools, ToolResult } from '../src/main/library/agentTools'

vi.mock('react/jsx-dev-runtime', async original => {
  const runtime = await original<typeof import('react/jsx-dev-runtime')>()
  return { ...runtime, jsxDEV: vi.fn(runtime.jsxDEV) }
})
beforeEach(() => vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) }))
afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals() })
const meeting = { meetingId: 'fiction', title: 'Lantern planning', startedAt: new Date(2026, 10, 24, 12).getTime() }
const names = ['find_meetings', 'search_words', 'search_meaning', 'get_summary', 'get_transcript'] as const
function stepFor(name: typeof names[number], status: 'running' | 'done' | 'error' | 'cancelled'): AgentStep {
  return { ...(name === 'find_meetings' ? { kind: 'found', count: 1 } : name === 'search_words' || name === 'search_meaning' ? { kind: name === 'search_words' ? 'words' : 'meaning', query: 'paper guide', count: 1 } : { kind: name === 'get_summary' ? 'summary' : 'transcript', title: meeting.title }),
    meetings: [meeting], call: { id: '1', name, status, startedAt: 1000, ...(status !== 'running' ? { durationMs: 1250 } : {}), query: 'paper guide', needsApproval: false } }
}
for (const name of names) for (const status of ['running', 'done', 'error', 'cancelled'] as const) it(`renders ${name} ${status} as one sentence with a working meeting chip`, () => {
  const onSource = vi.fn(), step = stepFor(name, status)
  const html = renderToStaticMarkup(createElement(AgentToolCall, { step, onSource, live: status === 'running' }))
  expect(html).toContain(`data-state="${status}"`)
  expect(html).not.toMatch(/<details|<summary/)
  expect(html.match(/<p[ >]/g)).toHaveLength(1)
  expect(html).toContain(meeting.title)
  expect(html).toContain('Nov 24, 2026')
  expect(html.includes('class="chat-step"')).toBe(status === 'running')
  expect(html).not.toContain('agent-duration')
  expect(html).not.toContain('1.3 sec')
  if (status === 'done' && name === 'search_words') expect(html).toContain('Searched for “paper guide” and found 1 meeting.')
  if (status === 'done' && name === 'get_summary') expect(html).toContain('Read the summary of Lantern planning.')
  if (status === 'done' && name === 'get_transcript') expect(html).toContain('Read part of the transcript of Lantern planning.')
  if (status === 'error') expect(html).toContain('That search could not finish.')
  if (status === 'cancelled') expect(html).toContain('Stopped')
  const button = vi.mocked(jsxDEV).mock.calls.find(([type, props]) => type === 'button' && (props as ComponentProps<'button'>).className === 'agent-meeting')![1] as ComponentProps<'button'>
  button.onClick!({} as Parameters<NonNullable<typeof button.onClick>>[0])
  expect(onSource).toHaveBeenCalledWith({ ...meeting, n: 0, atMs: null })
})
it('keeps a call in place, preserves repeated calls as distinct rows and persists terminal metadata as JSON', () => {
  const first = stepFor('get_summary', 'running'), done = stepFor('get_summary', 'done')
  let steps = recordAgentStep([], first)
  steps = recordAgentStep(steps, done)
  steps = recordAgentStep(steps, { ...done, call: { ...done.call!, id: '2' } })
  expect(steps).toHaveLength(2)
  expect(steps[0]).toEqual(done)
  expect(JSON.parse(JSON.stringify(steps))).toEqual(steps)
})
it('keeps working between tool calls and while writing, stopping only at a terminal state', () => {
  const turn: ConversationTurn = { id: 1, question: '', answer: '', sources: [], status: 'answering', steps: [] }
  const render = () => renderToStaticMarkup(createElement(AgentActivity, { turn, onSource() {} }))
  expect(render()).toContain('Thinking…')
  expect(render()).not.toContain('<details')
  turn.steps = [stepFor('search_words', 'running')]
  expect(render()).toContain('class="chat-step"')
  turn.answer = 'First words'
  expect(render()).toContain('class="chat-step"')
  turn.answer = ''
  turn.steps = [{ ...stepFor('search_words', 'done'), runDurationMs: 4200 }]
  expect(render()).toContain('class="chat-step"')
  for (const status of ['done', 'failed', 'stopped'] as const) {
    turn.status = status
    const html = render()
    expect(html).not.toContain('class="chat-step"')
    expect(html).toContain('4.2 sec')
    expect(html).toContain(status === 'done' ? 'Searched for “paper guide” and found 1 meeting. · 4.2 sec' : status === 'stopped' ? 'Stopped' : 'Yogurt couldn&#x27;t answer that.')
    expect(html).toContain('role="status"')
  }
  turn.steps = [{ kind: 'summary', title: 'Old saved meeting' }]
  expect(render()).toContain('Read the summary of Old saved meeting.')
  expect(render()).not.toContain('agent-duration')
})
it('uses native keyboard disclosures and existing reduced motion, without idle clocks, forced scroll or new animation', () => {
  const src = readFileSync(new URL('../src/renderer/src/components/AgentActivity.tsx', import.meta.url), 'utf8')
  const css = readFileSync(new URL('../src/renderer/src/workspace.css', import.meta.url), 'utf8').match(/[^{}]*\.agent-[^{}]*\{[^{}]*\}/g)!.join('\n')
  expect(src).not.toMatch(/scrollIntoView|open=|onKeyDown/)
  expect(src).toContain('if (!running) return')
  expect(src).toContain('clearInterval(timer)')
  expect(css).toContain(':focus-visible')
  expect(css).not.toMatch(/animation:|transition:/)
  expect(readFileSync(new URL('../src/renderer/src/styles.css', import.meta.url), 'utf8')).toContain('@media (prefers-reduced-motion: reduce) { .chat-step { animation:none')
})
const item = { ...meeting, atMs: null, text: 'The paper guide is ready.' }
const head: ToolResult = { items: [item], meetings: [{ id: meeting.meetingId, title: meeting.title, date: new Date(meeting.startedAt).toISOString(), people: [] }], step: { kind: 'found', count: 1 } }
for (const name of names) for (const status of ['done', 'error', 'cancelled'] as const) it(`emits ${name} start and ${status} exactly once without presentation data in model evidence`, async () => {
  const ac = new AbortController(), events: AgentStep[] = []
  let elapsed = 0, turns = 0, late!: (result: ToolResult) => void
  const result: ToolResult = { items: [item], step: stepFor(name, 'done') }
  // Tool implementations only return ordinary step text. Presentation metadata belongs to runAgent.
  delete result.step.call; delete result.step.meetings
  const tools = { headStart: () => head, call: vi.fn(async () => {
    elapsed += 1250
    if (status === 'error') throw new Error('Private diagnostic must not reach the UI')
    if (status === 'cancelled') return new Promise<ToolResult>(resolve => { late = resolve; ac.abort() })
    return result
  }) } satisfies AskTools
  const model: AgentModel = { contextSize: 32768, count: async text => text.map(s => Math.ceil(s.length / 4)), turn: async req => {
    if (++turns === 1) return { text: '', history: req.history, calls: [{ name, args: { words: 'paper guide', meeting_id: meeting.meetingId } }], read: 1, written: 1 }
    const evidence = JSON.stringify(req.history)
    expect(evidence).not.toMatch(/needsApproval|durationMs|runDurationMs|startedAt/)
    return { text: 'The paper guide is ready. [1]', history: req.history, calls: [], read: 1, written: 1 }
  } }
  const work = runAgent({ tools, model, question: 'Paper guide', history: [], now: 1000, clock: () => elapsed, signal: ac.signal, onStep: event => events.push(event) })
  if (status === 'cancelled') await expect(work).rejects.toThrow()
  else await work
  const calls = events.filter(s => s.call)
  expect(calls.map(s => s.call!.status)).toEqual(['running', status])
  expect(calls[0].call!.id).toBe(calls[1].call!.id)
  expect(calls[1].call!.durationMs).toBe(1250)
  expect(calls[1].call!.needsApproval).toBe(false)
  expect(JSON.stringify(events)).not.toContain('Private diagnostic')
  if (late) { const count = events.length; late(result); await Promise.resolve(); expect(events).toHaveLength(count) }
})

it('counts distinct successful reads, keeps repeated steps and puts the chips one click away', () => {
  const items = Array.from({ length: 5 }, (_, i) => ({ ...meeting, meetingId: String(i), title: i === 0 ? meeting.title : 'Review' }))
  const steps: AgentStep[] = [
    { kind: 'found', count: 7, meetings: items, runDurationMs: 8000 },
    ...items.slice(0, 3).map(m => ({ kind: 'summary' as const, title: m.title, meetings: [m] })),
    { kind: 'transcript', title: meeting.title, meetings: [items[0]] },
    stepFor('get_summary', 'error'), stepFor('get_transcript', 'cancelled'),
  ]
  const turn: ConversationTurn = { id: 1, question: '', answer: 'A decision.', status: 'done', sources: [], steps }
  const html = renderToStaticMarkup(createElement(AgentActivity, { turn, onSource() {} }))
  expect(html).toContain('Read Lantern planning and 2 more · 8 sec')
  expect(html.match(/<summary>/g)).toHaveLength(1)
  expect(html.match(/<li /g)).toHaveLength(steps.length)
  const [first, ...rows] = html.split('</li>')
  expect(first.match(/<button /g)).toHaveLength(3)
  expect(first).toContain('and 4 more')
  expect(first).toContain('title="Lantern planning"')
  expect(rows[0]).toContain('Read the summary of Lantern planning.')
  expect(rows[3]).toContain('Read part of the transcript of Lantern planning.')
  expect(rows.slice(0, 4).join('')).not.toContain('<button ')
})

it('keeps one working link for a repeated read beyond the visible results even when titles match', () => {
  const other = ['a', 'b', 'c'].map(meetingId => ({ ...meeting, meetingId }))
  const steps: AgentStep[] = [
    { kind: 'found', count: 4, meetings: [...other, meeting] },
    { kind: 'summary', title: meeting.title, meetings: [meeting] },
    { kind: 'transcript', title: meeting.title, meetings: [meeting] },
  ]
  const onSource = vi.fn()
  const turn: ConversationTurn = { id: 1, question: '', answer: 'A decision.', status: 'done', sources: [], steps }
  const html = renderToStaticMarkup(createElement(AgentActivity, { turn, onSource }))
  const [found, summary, transcript] = html.split('</li>')
  expect(found.match(/<button /g)).toHaveLength(3)
  expect(summary).toContain('<button ')
  expect(transcript).not.toContain('<button ')
  const button = vi.mocked(jsxDEV).mock.calls.filter(([type]) => type === 'button').at(-1)![1] as ComponentProps<'button'>
  button.onClick!({} as React.MouseEvent<HTMLButtonElement>)
  expect(onSource).toHaveBeenCalledWith({ ...meeting, n: 0, atMs: null })
})

it.each(['running', 'done', 'error', 'cancelled'] as const)('only drops the repeated chip if the %s read names the meeting', status => {
  const steps: AgentStep[] = [
    { kind: 'words', query: 'guide', count: 1, meetings: [meeting] },
    stepFor('get_summary', status),
  ]
  const turn: ConversationTurn = { id: 1, question: '', answer: '', status: 'answering', sources: [], steps }
  const html = renderToStaticMarkup(createElement(AgentActivity, { turn, onSource() {} }))
  const [search, read] = html.split('</li>')
  expect(search).toContain('<button ')
  expect(read.includes('<button ')).toBe(status === 'error' || status === 'cancelled')
})

it('uses saved titles for older reads and never counts a search result alone as a read', () => {
  const turn: ConversationTurn = { id: 1, question: '', answer: 'A decision.', status: 'done', sources: [], steps: [{ kind: 'found', count: 5, meetings: [meeting] }] }
  const header = () => renderToStaticMarkup(createElement(AgentActivity, { turn, onSource() {} })).split('</summary>')[0]
  expect(header()).toContain('Found 5 meetings.')
  turn.steps!.push({ kind: 'summary', title: 'Old review' }, { kind: 'transcript', title: 'Old review' })
  expect(header()).toContain('Read Old review')
  expect(header()).not.toContain('and 1 more')
})

it.each(['thinking', 'between', 'read', 'search', 'writing', 'done', 'failed', 'stopped'] as const)('shows the existing yogurt dots only while working without answer words in %s', state => {
  const turn: ConversationTurn = { id: 1, question: '', answer: state === 'writing' ? 'First words' : '', sources: [], status: state === 'done' || state === 'failed' || state === 'stopped' ? state : 'answering',
    steps: state === 'thinking' ? [] : [stepFor(state === 'read' ? 'get_summary' : 'search_words', state === 'read' || state === 'search' ? 'running' : 'done')] }
  const html = renderToStaticMarkup(createElement(AgentActivity, { turn, onSource() {} }))
  const waiting = ['thinking', 'between', 'read', 'search'].includes(state)
  expect(html.includes('data-testid="thinking-dots"')).toBe(waiting)
  if (waiting) {
    expect(html.match(/data-testid="thinking-dots"/g)).toHaveLength(1)
    expect(html.indexOf('data-testid="thinking-dots"')).toBeLessThan(html.indexOf('class="chat-step"'))
  }
})
it('keeps the dots until buffered answer words actually begin revealing', () => {
  const turn: ConversationTurn = { id: 1, question: '', answer: 'Buffered words', sources: [], status: 'answering' }
  for (const answerVisible of [false, true]) {
    const html = renderToStaticMarkup(createElement(AgentActivity, { turn, answerVisible, onSource() {} }))
    expect(html.includes('data-testid="thinking-dots"')).toBe(!answerVisible)
  }
})

it('keeps the completed header total and screen-reader status while hiding row times', () => {
  const turn: ConversationTurn = { id: 1, question: '', answer: 'A decision.', status: 'done', sources: [], steps: [{ ...stepFor('get_summary', 'done'), runDurationMs: 17700 }] }
  const html = renderToStaticMarkup(createElement(AgentActivity, { turn, onSource() {} }))
  expect(html).toContain('Read Lantern planning · 17.7 sec')
  expect(html).toContain('title="Lantern planning"')
  expect(html.match(/class="agent-duration"/g)).toHaveLength(1)
  expect(html).not.toContain('1.3 sec')
})

it('shows both saved titles and sends only the conversation and turn for Undo while available', async () => {
  const undoAction = vi.fn()
  vi.stubGlobal('window', { yogurt: { conversations: { undoAction } } })
  const action = { kind: 'rename' as const, meetingId: 'note', before: { title: 'Weekly review', titleSource: 'auto' as const }, title: 'Pricing review' }
  const turn: ConversationTurn = { id: 7, question: '', answer: '', sources: [], status: 'stopped', steps: [{ kind: 'rename', action }] }
  const render = (canUndo: boolean) => renderToStaticMarkup(createElement(AskActionCard, { turn: { ...turn, canUndo }, id: 'chat' }))
  const card = render(true)
  expect(card).toContain('Weekly review')
  expect(card).toContain('Pricing review')
  expect(card).toContain('Undo')
  const button = vi.mocked(jsxDEV).mock.calls.find(([type]) => type === 'button')![1] as ComponentProps<'button'>
  await button.onClick!({} as Parameters<NonNullable<typeof button.onClick>>[0])
  expect(undoAction).toHaveBeenCalledWith('chat', 7)
  expect(render(false)).not.toContain('<button')
  expect(render(false)).toContain('Pricing review')
  // after Undo the title the meeting has now is the one the card ends on
  const undone = renderToStaticMarkup(createElement(AskActionCard, { turn: { ...turn, steps: [{ kind: 'rename', action: { ...action, undone: true } }] }, id: 'chat' }))
  expect(undone).toContain('Rename undone.')
  expect(undone.indexOf('Pricing review')).toBeLessThan(undone.indexOf('Weekly review'))
  expect(card.indexOf('Weekly review')).toBeLessThan(card.indexOf('Pricing review'))
})

it('asks before moving, sends just the decision and offers Undo only after approval', async () => {
  const decideAction = vi.fn().mockResolvedValue(true), undoAction = vi.fn().mockResolvedValue(true)
  vi.stubGlobal('window', { yogurt: { conversations: { decideAction, undoAction } } })
  const render = (status: 'pending' | 'dismissed' | 'done', undone = false) => {
    vi.mocked(jsxDEV).mockClear()
    const step: AgentStep = {
      kind: 'move', call: { id: '1', name: 'move_meeting', status, needsApproval: true, startedAt: 0 },
      action: { kind: 'move', meetingId: 'note', folderId: 'folder', folderName: 'Customers', moveId: status === 'done' ? 'link' : undefined, undone },
    }
    const turn: ConversationTurn = { id: 7, question: '', answer: '', status: 'done', sources: [], steps: [step], canUndo: status === 'done' && !undone }
    const html = renderToStaticMarkup(createElement(AskActionCard, { turn, id: 'chat' }))
    const buttons = vi.mocked(jsxDEV).mock.calls.filter(([type]) => type === 'button').map(([, props]) => props as ComponentProps<'button'>)
    return { text: html.replace(/<[^>]+>/g, ''), buttons }
  }
  for (const approve of [true, false]) {
    const asking = render('pending')
    expect(asking.text).toContain('Move to Customers?')
    expect(asking.buttons.map(b => b.children)).toEqual(['Move', 'Not now'])
    await asking.buttons[approve ? 0 : 1].onClick!({} as React.MouseEvent<HTMLButtonElement>)
    expect(decideAction).toHaveBeenLastCalledWith('chat', 7, approve)
  }
  expect(undoAction).not.toHaveBeenCalled()
  expect(render('dismissed')).toEqual({ text: 'Meeting not moved.', buttons: [] })
  const moved = render('done')
  expect(moved.text).toContain('Moved to Customers.')
  expect(moved.buttons.map(b => b.children)).toEqual(['Undo'])
  await moved.buttons[0].onClick!({} as React.MouseEvent<HTMLButtonElement>)
  expect(undoAction).toHaveBeenCalledWith('chat', 7)
  expect(render('done', true)).toEqual({ text: 'Move undone.', buttons: [] })
  // the activity line keeps what Ask did; only the card says it was undone
  expect(agentStepText({ kind: 'move', call: { id: 'c', name: 'move', status: 'done', startedAt: 0, needsApproval: true }, action: { kind: 'move', meetingId: 'note', folderId: 'folder', folderName: 'Customers', moveId: 'link', undone: true } })).toBe('Moved to Customers.')
})
