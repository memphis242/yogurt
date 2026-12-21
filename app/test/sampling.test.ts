import { expect, it } from 'vitest'
import { samplingFor, samplingOf } from '../src/engine/sampling'

it('each model family gets the sampling its makers recommend; loops stay damped for all', () => {
  expect(samplingFor('gemma4')).toMatchObject({ temperature: 1, topP: 0.95, topK: 64 })
  expect(samplingFor('gpt-oss')).toMatchObject({ temperature: 1, topP: 1 })
  expect(samplingFor('qwen3')).toMatchObject({ temperature: 0.6, topP: 0.95, topK: 20 })
  // anything unknown: the careful settings
  expect(samplingFor(undefined)).toEqual(samplingFor('qwen3'))
  for (const a of ['gemma4', 'gpt-oss', 'qwen3']) expect(samplingFor(a).repeatPenalty).toBeTruthy()
})

it('a request that names its sampling gets exactly that, in the engine’s terms; without one, the architecture’s', () => {
    expect(samplingOf('gemma4', { temperature: 0.7, topP: 0.8, topK: 20, minP: 0.05, repeatPenalty: 1, presencePenalty: 1.5 }))
      .toEqual({ temperature: 0.7, topP: 0.8, topK: 20, minP: 0.05, repeatPenalty: { lastTokens: 256, penalty: 1, presencePenalty: 1.5 } })
    expect(samplingOf('gemma4')).toEqual(samplingFor('gemma4'))
  expect(samplingOf(undefined)).toEqual(samplingFor('qwen3'))
})
