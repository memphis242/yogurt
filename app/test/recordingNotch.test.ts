import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WidgetModel } from '../src/main/widgetModel'
import { RecordingNotch } from '../src/renderer/src/windows/Widget'
import { notchLayout } from '../src/shared/widgetMorph'

const hover = vi.hoisted(() => ({ open: true }))
vi.mock('../src/renderer/src/windows/widgetMorph', () => ({ useWidgetMorph: () => hover }))
beforeEach(() => { hover.open = true; vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) }) })
afterEach(() => { vi.unstubAllGlobals() })

function recording(timing = 'live') {
  const model = new WidgetModel()
  model.start({ id: 'sample', title: 'Review', startedAt: 0, transcriptionManual: timing === 'manual', transcriptionDeferred: timing === 'deferred' })
  return model
}
function render(model: WidgetModel) {
  const display = { id: 1, bounds: { x: 0, y: 0, width: 1512, height: 982 } }
  const layout = notchLayout(display, { displayId: 1, left: 663, right: 848, height: 32 })!
  return renderToStaticMarkup(createElement(RecordingNotch, { view: model.view(97_000)!, time: '1:37', layout }))
}

it.each(['live', 'manual', 'deferred'])('opens the whole panel, with an independent microphone and transcript space only for live speech (%s)', timing => {
  const html = render(recording(timing))
  expect(html).toMatch(/<button[^>]+class="notch-open"[^>]+aria-label="Open Review"[^>]*><\/button>/)
  expect(html).toContain('aria-label="Mute my mic"')
  expect(html).not.toMatch(/\btitle=/)
  expect(html.match(/<button\b/g)).toHaveLength(2)
  if (timing === 'live') expect(html).toContain('aria-label="Transcript"')
  else {
    expect(html).not.toContain('notch-panel')
    expect(html).toContain('--open-height:44px')
  }
})

it('shows the meter, and no elapsed time, open or closed', () => {
  const model = recording()
  for (const open of [false, true, false]) {
    hover.open = open
    const html = render(model)
    expect(html).toContain('class="notch-indicator" aria-hidden="true"')
    expect(html).toContain('data-testid="notch-level"')
    expect(html).not.toContain('1:37')
    expect(html).not.toContain('role="timer"')
  }
})

it('keeps the meter live while muted and widens both ears for the mute button', () => {
  const model = recording()
  const unmuted = render(model)
  model.micState = 'off'
  const html = render(model)
  expect(html).toContain('data-testid="notch-level"')
  expect(html).toContain('data-muted="true"')
  const width = (h: string) => Number(h.match(/--compact-width:(\d+)px/)![1])
  expect(width(html)).toBe(width(unmuted) + 64)
})

it('carries mute on the microphone without repeating it in the row, tooltip or announcement', () => {
  const model = recording()
  model.micState = 'off'
  const html = render(model)
  expect(html).toContain('aria-pressed="true"')
  expect(html).toContain('aria-label="Unmute my mic"')
  expect(html).not.toMatch(/\btitle=/)
  expect(html).not.toContain('Mic off in Yogurt')
  expect(html).not.toContain('class="notch-status"')
  expect(html).toContain('--open-height:272px')
})

it('keeps the paused, warning and stopping messages below the expanded clock', () => {
  const model = recording()
  model.pause(true, 97_000)
  expect(render(model)).toMatch(/class="notch-status"[^>]*>Paused<\/p>/)
  expect(render(model)).toContain('--open-height:296px')
  model.micState = 'unconfirmed'
  expect(render(model)).toContain('Mic mute couldn’t be confirmed.')
  model.micState = 'on'; model.stop(97_000)
  const html = render(model)
  expect(html).toMatch(/class="notch-status"[^>]*>Stopping…<\/p>/)
  expect(html).not.toContain('class="notch-stopping"')
})

it.each(['manual', 'deferred'])('keeps stopping visible in the expanded view without a transcript (%s)', timing => {
  const model = recording(timing)
  model.stop(97_000)
  const html = render(model)
  expect(html).toMatch(/class="notch-status"[^>]*>Stopping…<\/p>/)
  expect(html).not.toContain('aria-label="Transcript"')
})
