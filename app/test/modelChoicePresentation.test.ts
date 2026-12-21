import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { LOCALES, setLanguage } from '../src/shared/i18n'
import type { ModelChoiceState, ModelOption, ModelRuntime } from '../src/shared/modelChoice'
import { ModelChoiceSettings } from '../src/renderer/src/components/ModelChoiceSettings'

const held = vi.hoisted(() => ({ state: undefined as unknown, call: 0 }))
vi.mock('react', async importOriginal => {
  const react = await importOriginal<typeof import('react')>()
  return { ...react, useState: (...args: Parameters<typeof react.useState>) => held.call++ === 0 ? [held.state, vi.fn()] : react.useState(...args) }
})
afterEach(() => { setLanguage('en'); held.state = undefined; held.call = 0 })

const makers: ModelRuntime = { temperature: 1, topP: 0.95, topK: 64, minP: 0, repeatPenalty: 1.05, presencePenalty: 0.5, processorOnly: false }
const option = (o: Partial<ModelOption> & { id: string; name: string }): ModelOption => ({ bytes: 5_150_000_000, fits: true, slow: false, wordsPerSec: 20, onProcessor: false, here: true, runtime: makers, recommended: makers, changed: false, ...o })
const small = option({ id: 'small', name: 'Small 4B' })
const muse = option({ id: 'muse', name: 'Muse 30B', bytes: 15_690_000_000, slow: true, wordsPerSec: 1.8, onProcessor: true })
const huge = option({ id: 'huge', name: 'Huge 120B', fits: false, wordsPerSec: undefined })
function render(state: Partial<ModelChoiceState>) {
  held.state = { options: [small, muse, huge], choices: {}, automatic: { id: 'small', name: 'Small 4B' }, elsewhere: false, ...state }; held.call = 0
  return renderToStaticMarkup(createElement(ModelChoiceSettings))
}
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')

it('nothing chosen: summaries are Automatic with the model’s name, the other jobs follow the summaries, and nothing warns', () => {
  const html = render({})
  expect(text(html)).toContain('Which model does what')
  expect(text(html)).toContain('Automatic (Small 4B)')
  expect(text(html).match(/Same as summaries/g)?.length).toBe(2)
  expect(html).not.toContain('model-choice-summary-slow')
  // a model too big for this computer is named, not offered
  expect(text(html)).toContain('Not offered here, because they need more memory: Huge 120B')
})
it('a slow model chosen for summaries says how slow, and that it runs on the processor', () => {
  const html = render({ choices: { summary: 'muse' } })
  expect(html).toContain('data-testid="model-choice-summary-slow"')
  expect(text(html)).toContain('Muse 30B runs on the processor here, at about 1.8 words a second. A summary can take many minutes.')
  expect(html).not.toContain('model-choice-ask-slow')
})
it('a chosen model still downloading shows its progress and that it is used afterwards', () => {
  const html = render({ options: [small, { ...muse, here: false, fraction: 0.42 }, huge], choices: { summary: 'muse' } })
  expect(text(html)).toContain('Downloading · 42% · Used once it has downloaded.')
})
it('a chosen model that did not download says so, with a way to try again', () => {
  const html = render({ options: [small, { ...muse, here: false, problem: 'No connection' }, huge], choices: { ask: 'muse' } })
  expect(text(html)).toContain('Muse 30B didn’t download.')
  expect(text(html)).toContain('Try again')
})
it('runtime settings show the model that writes the summaries, each value in a field, and the way back only once something was changed', () => {
  const plain = render({ choices: { summary: 'muse' } })
  for (const key of ['temperature', 'topP', 'topK', 'minP', 'repeatPenalty', 'presencePenalty']) expect(plain).toContain(`data-testid="model-runtime-${key}"`)
  expect(plain).toMatch(/id="model-runtime-temperature"[^>]*value="1"/)
  expect(plain).toMatch(/data-testid="model-runtime-processor"[^>]*aria-checked="false"/)
  expect(plain).not.toContain('model-runtime-reset')
  const changed = render({ options: [small, { ...muse, runtime: { ...makers, temperature: 0.4, processorOnly: true }, changed: true }, huge], choices: { summary: 'muse' } })
  expect(changed).toMatch(/id="model-runtime-temperature"[^>]*value="0.4"/)
  expect(text(changed)).toContain('Recommended: 1')
  expect(changed).toMatch(/data-testid="model-runtime-processor"[^>]*aria-checked="true"/)
  expect(changed).toContain('data-testid="model-runtime-reset"')
})
it('says when another AI writes the notes', () => {
  expect(text(render({ elsewhere: true }))).toContain('These choices apply when this computer writes the notes.')
  expect(text(render({}))).not.toContain('These choices apply')
})
it('renders in every language without an English sentence left in', () => {
  for (const { id: locale } of LOCALES.filter(l => l.id !== 'en')) {
    setLanguage(locale)
    const html = text(render({ choices: { summary: 'muse' }, options: [small, { ...muse, changed: true, runtime: { ...makers, temperature: 0.4 } }, huge] }))
    for (const english of ['Which model does what', 'Same as summaries', 'How each model runs', 'Run on the processor only', 'Use recommended values', 'A summary can take many minutes'])
      expect(html, `${locale}: ${english}`).not.toContain(english)
  }
})
