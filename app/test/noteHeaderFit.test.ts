import { afterEach, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Meeting } from '../src/shared/types'
import { fitEventName, NoteDate } from '../src/renderer/src/components/NoteDate'

afterEach(() => vi.unstubAllGlobals())

const eventTitle = 'BOWLS AND DOMION — a very long meeting title'
const startedAt = new Date(2026, 9, 5, 10, 30).getTime()

function linkedDate(title: string) {
  vi.stubGlobal('window', { yogurt: { capabilities: { calendar: true } } })
  const m = { title, startedAt, eventId: 'linked', eventTitle } as Meeting
  return renderToStaticMarkup(createElement(NoteDate, { m }))
}

it('keeps a complete short name and drops a truncated stub', () => {
  const fits = (text: string) => text.length <= 3
  expect(fitEventName('1:1', fits)).toBe('1:1')
  expect(fitEventName('Planning', fits)).toBe('')
  expect(fitEventName('QA review', fits)).toBe('')
})

it('ends the longest fitting name with an ellipsis and no spare space', () => {
  expect(fitEventName('Launch review', text => text.length <= 8)).toBe('Launch…')
  expect(fitEventName('Launch review', text => text.length <= 6)).toBe('Launc…')
})

it('never splits a combined character when shortening an event name', () => {
  expect(fitEventName('ABC👩‍💻 sync', text => text.length <= 6)).toBe('ABC…')
})

it('keeps the full linked name available in the tooltip and accessible name after renaming the note', () => {
  const date = linkedDate('Launch review')
  expect(date).toContain(`title="${eventTitle}"`)
  expect(date).toContain(`aria-label="${eventTitle}, `)
  const [prefix] = date.split('<span class="note-date-chip-time">')
  expect(prefix.replace(/<[^>]*>/g, '')).toBe(`${eventTitle}, `)
})

it('keeps the event name and time accessible even when the heading already names the event', () => {
  const date = linkedDate(eventTitle)
  expect(date).not.toContain('note-date-chip-event')
  expect(date).not.toContain('data-when=')
  expect(date).not.toContain('class="note-date-chip-time">,')
  const label = date.match(/aria-label="([^"]+)"/)?.[1]
  expect(label).toContain(eventTitle)
  expect(label).toContain('10:30')
  expect(label).toBe(linkedDate('Launch review').match(/aria-label="([^"]+)"/)?.[1])
})
