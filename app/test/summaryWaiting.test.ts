import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it } from 'vitest'
import { setLanguage } from '../src/shared/i18n'
import type { NoteView } from '../src/shared/types'
import { SummaryWaiting } from '../src/renderer/src/components/SummaryWaiting'
import { summaryStep } from '../src/renderer/src/summaryPresentation'

afterEach(() => setLanguage('en'))

function waiting(notes: Partial<NoteView>) {
  const step = summaryStep({ status: 'waiting', draft: '', ...notes })
  const html = renderToStaticMarkup(createElement(SummaryWaiting, { step }))
  const rows = [...html.matchAll(/<li\b.*?<\/li>/g)].map(m => m[0])
  const text = (row: string) => row.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  return { html, text: text(html), rows: rows.map(text), current: rows.filter(row => row.includes('aria-current="step"')).map(text) }
}

it.each([
  [{}, 'Preparing…'],
  [{ step: 'loading' }, 'Loading the model…'],
  [{ held: 'dictation' }, 'Waiting for dictation to finish'],
  [{ step: 'queued' }, 'Waiting for another task to finish'],
  [{ step: 'recording' }, 'Waiting for recording to stop'],
  [{ step: 'backlog' }, 'Waiting for transcription to catch up'],
  [{ reading: 'notes' }, 'Reading your notes'],
  [{ reading: 'transcript' }, 'Reading the transcript'],
  [{ status: 'writing', reading: 'transcript' }, 'Reading the transcript'],
  [{ status: 'writing', reading: { current: 1, parts: [{ startMs: 0, endMs: 90_000 }] } }, 'Reading the transcript'],
  [{ status: 'writing' }, 'Summarizing'],
  [{ status: 'writing', draft: '## ' }, 'Summarizing'],
] satisfies [Partial<NoteView>, string][])('shows only the current activity for %j', (notes, label) => {
  const { html, text } = waiting(notes)
  expect(text).toBe(label)
  expect(html).not.toMatch(/<h[1-6]|<ol|<li\b/)
  // the tab and the toolbar carry the spinner: the line adds none
  expect(html).not.toContain('data-icon="Loader"')
})

const reading = { current: 3, parts: [
  { startMs: 500, endMs: 624_000, name: 'Launch plan' }, { startMs: 625_000, endMs: 2_300_000 },
  { startMs: 2_301_000, endMs: 3_605_000 }, { startMs: 3_606_000, endMs: 4_000_000 },
] }

it('lists only the timed parts and names completed parts when available', () => {
  const { html, text, rows, current } = waiting({ status: 'writing', reading })
  expect(rows).toEqual([
    '0:00 – 10:24 Launch plan · Read', '10:25 – 38:20 · Read', '38:21 – 1:00:05', '1:00:06 – 1:06:40',
  ])
  expect(text).toBe(['Part 3 of 4', ...rows].join(' '))
  expect(html).not.toMatch(/<h[1-6]/)
  expect(current).toEqual([rows[2]])
})

it('keeps all twelve ranges available while reading the last one', () => {
  const parts = Array.from({ length: 12 }, (_, i) => ({ startMs: i * 600_000, endMs: (i + 1) * 600_000 }))
  const { text, rows, current } = waiting({ status: 'writing', reading: { current: 12, parts } })
  expect(text).toContain('Part 12 of 12')
  expect(rows).toHaveLength(12)
  expect(rows[0]).toContain('0:00 – 10:00')
  expect(current).toEqual(['1:50:00 – 2:00:00'])
})

it('localizes the visible line and count without making the list a second live region', () => {
  setLanguage('fr')
  expect(waiting({ reading: 'notes' }).text).toBe('Lecture de vos notes')
  expect(waiting({ status: 'writing' }).text).toBe('Résumé en cours')
  const { html } = waiting({ status: 'writing', reading })
  expect(html).toContain('aria-hidden="true">Partie 3 sur 4<')
  expect(html).not.toMatch(/aria-live|role="status"/)
})
