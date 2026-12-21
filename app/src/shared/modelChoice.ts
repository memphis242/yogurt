import type { Sampling } from '@yogurt/picker'

/**
 * Settings → Models, "Which model does what": the jobs this computer's notes model does, each with a model of its own
 * when one is chosen. summary: summaries (and reading a meeting ahead for one). ask: Ask and questions about a
 * meeting. small: titles, one-line descriptions and folder suggestions. Nothing chosen: summaries use the model this
 * computer was given, and the other two use whatever writes the summaries, so one model stays loaded.
 */
export const MODEL_JOBS = ['summary', 'ask', 'small'] as const
export type ModelJob = (typeof MODEL_JOBS)[number]
export const isModelJob = (v: unknown): v is ModelJob => MODEL_JOBS.includes(v as ModelJob)
/** a catalog model's id for each job that has its own */
export type ModelChoices = Partial<Record<ModelJob, string>>

/** How one model runs: its sampling, and whether it stays off the graphics */
export type ModelRuntime = Sampling & { /** the processor alone, never the graphics (built-in graphics can be slower than a fast processor) */ processorOnly: boolean }
export type RuntimeChange = Partial<ModelRuntime>

/** what each sampling value may be; the same limits the catalog is checked against */
export const SAMPLING_LIMITS: Record<keyof Sampling, { min: number; max: number; step: number; whole?: true }> = {
  temperature: { min: 0, max: 2, step: 0.05 },
  topP: { min: 0.01, max: 1, step: 0.01 },
  topK: { min: 0, max: 1000, step: 1, whole: true },
  minP: { min: 0, max: 1, step: 0.01 },
  repeatPenalty: { min: 1, max: 2, step: 0.01 },
  presencePenalty: { min: 0, max: 2, step: 0.05 },
}
export const SAMPLING_KEYS = Object.keys(SAMPLING_LIMITS) as (keyof Sampling)[]

/** A change to a model's runtime settings as Settings may send it: known keys, numbers within their limits. Nothing: not one. */
export function runtimeChange(v: unknown): RuntimeChange | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined
  const out: RuntimeChange = {}
  for (const [key, value] of Object.entries(v)) {
    if (key === 'processorOnly') { if (typeof value !== 'boolean') return undefined; out.processorOnly = value; continue }
    const limit = SAMPLING_LIMITS[key as keyof Sampling]
    if (!limit || typeof value !== 'number' || !Number.isFinite(value) || value < limit.min || value > limit.max || (limit.whole && !Number.isInteger(value))) return undefined
    out[key as keyof Sampling] = value
  }
  return out
}

/** the saved changes that still differ from the model's own values: what is worth keeping in settings */
export function changedFrom(base: ModelRuntime, change: RuntimeChange): RuntimeChange {
  const out: RuntimeChange = {}
  for (const key of [...SAMPLING_KEYS, 'processorOnly'] as (keyof ModelRuntime)[]) {
    const v = change[key]
    if (v !== undefined && v !== base[key]) (out as Record<string, unknown>)[key] = v
  }
  return out
}

/** One model as Settings → Models offers it for a job */
export type ModelOption = {
  id: string
  name: string
  description?: string
  bytes: number
  /** it fits in this computer's memory */
  fits: boolean
  /** it fits but writes slowly here: chosen anyway, a summary takes minutes */
  slow: boolean
  /** words a second it is expected to write here, roughly (nothing: it doesn't fit) */
  wordsPerSec?: number
  /** it would run on the processor alone */
  onProcessor: boolean
  /** downloaded and checked */
  here: boolean
  /** downloading now, 0 to 1 */
  fraction?: number
  /** its last download failed, in plain words */
  problem?: string
  /** how it runs now, the maker's values, and whether anything was changed */
  runtime: ModelRuntime
  recommended: ModelRuntime
  changed: boolean
}
export type ModelChoiceState = {
  options: ModelOption[]
  choices: ModelChoices
  /** the model this computer was given: what "Automatic" means (nothing: not known yet) */
  automatic?: { id: string; name: string }
  /** another AI writes the notes (Settings → Models, AI model): these choices wait until this computer does again */
  elsewhere: boolean
}
