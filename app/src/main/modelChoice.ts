import { basename, join } from 'node:path'
import { assess, type CatalogModel, type Hardware, type Sampling } from '@yogurt/picker'
import { changedFrom, isModelJob, runtimeChange, SAMPLING_KEYS, type ModelChoices, type ModelChoiceState, type ModelJob, type ModelOption, type ModelRuntime, type RuntimeChange } from '../shared/modelChoice'
import { fileNameFor } from './downloader'

/** one file of a model: where it comes from and what it must hash to */
export type ModelFilePart = { url: string; sha256: string; bytes: number; fileName: string }

/** every file of a catalog model's build, the first one first (the one the engine is given) */
export function filesOf(m: CatalogModel): ModelFilePart[] {
  const b = m.builds[0]
  const rest = b.parts ?? []
  const first = Math.max(1, Math.round(b.sizeGB * 1e9) - rest.reduce((n, p) => n + p.bytes, 0))
  return [{ url: b.url, sha256: b.sha256, bytes: rest.length ? first : Math.round(b.sizeGB * 1e9), fileName: fileNameFor(b.url) },
    ...rest.map(p => ({ ...p, fileName: fileNameFor(p.url) }))]
}

/** what a model without sampling in the catalog gets shown as its own: the engine's careful default (src/engine/sampling.ts) */
const PLAIN: Sampling = { temperature: 0.6, topP: 0.95, topK: 20, minP: 0, repeatPenalty: 1.05, presencePenalty: 0.5 }
/** tokens to words, roughly, for "about N words a second" */
const WORDS_PER_TOKEN = 0.75
/** the picker's "writes well" speed: a slower model chosen by hand is given this many times longer before it counts as stuck */
const WELL_TOK_PER_SEC = 15
const MOST_PATIENCE = 12

type Saved = { localModels?: ModelChoices; modelRuntime?: Record<string, RuntimeChange> }

/**
 * Settings → Models, "Which model does what": a model of the person's own choosing for summaries, for Ask and for the
 * small jobs, from the catalog, where it fits in this computer's memory; and how each model runs (its makers' sampling
 * unless changed, and the processor alone if asked). A chosen model downloads first and is used once it is here; until
 * then, and whenever its file is gone, the model this computer was given writes instead.
 */
export function createModelChoice(d: {
  models: CatalogModel[]
  hardware: () => Promise<Hardware>
  /** the llm folder inside the models folder */
  dir: string
  settings: () => Saved
  save: (patch: Saved) => void
  /** the model this computer was given (setup's), once it is in */
  automaticPath: () => string | undefined
  verified: (dir: string, fileName: string, sha256: string) => boolean
  /** download one file into dir (resumed, checked); the path it landed at */
  fetch: (file: ModelFilePart & { dir: string }) => Promise<string>
  /** downloads under way, by path, 0 to 1 */
  downloads: () => ReadonlyMap<string, number>
  elsewhere: () => boolean
  /** a choice or a download changed: Settings shows it */
  changed?: () => void
}) {
  const byId = (id: unknown) => d.models.find(m => m.id === id)
  const pathOf = (m: CatalogModel) => join(d.dir, fileNameFor(m.builds[0].url))
  const byPath = (path?: string) => path ? d.models.find(m => fileNameFor(m.builds[0].url) === basename(path)) : undefined
  const here = (m: CatalogModel) => filesOf(m).every(f => d.verified(d.dir, f.fileName, f.sha256))
  const choices = (): ModelChoices => {
    const saved = d.settings().localModels ?? {}, out: ModelChoices = {}
    for (const [job, id] of Object.entries(saved)) if (isModelJob(job) && byId(id)) out[job] = id
    return out
  }
  /** the model chosen for a job: its own, else (Ask and the small jobs) the one that writes the summaries */
  const chosenFor = (job: ModelJob): CatalogModel | undefined => { const c = choices(); return byId(c[job]) ?? (job === 'summary' ? undefined : byId(c.summary)) }
  const recommended = (m: CatalogModel): ModelRuntime => ({ ...(m.sampling ?? PLAIN), processorOnly: false })
  const runtime = (m: CatalogModel): ModelRuntime => ({ ...recommended(m), ...(runtimeChange(d.settings().modelRuntime?.[m.id]) ?? {}) })

  const working = new Map<string, Promise<void>>()
  const problems = new Map<string, string>()
  /** how fast each model is expected to write here, once the hardware is known (the engine asks without waiting) */
  let speeds: Map<string, number> | undefined
  const assessed = async () => {
    const all = assess(await d.hardware(), d.models)
    speeds = new Map(all.flatMap(a => a.choice ? [[a.model.id, a.choice.estTokPerSec] as const] : []))
    return all
  }
  const fraction = (m: CatalogModel): number | undefined => {
    const files = filesOf(m), downloads = d.downloads()
    if (!working.has(m.id) && !files.some(f => downloads.has(join(d.dir, f.fileName)))) return undefined
    const total = files.reduce((n, f) => n + f.bytes, 0)
    return files.reduce((n, f) => n + f.bytes * (d.verified(d.dir, f.fileName, f.sha256) ? 1 : downloads.get(join(d.dir, f.fileName)) ?? 0), 0) / total
  }
  const download = (m: CatalogModel): Promise<void> => {
    const running = working.get(m.id)
    if (running) return running
    if (here(m)) return Promise.resolve()
    problems.delete(m.id)
    console.info('NOTES', `downloading ${m.id}, chosen in Settings (${m.builds[0].sizeGB.toFixed(1)} GB)`)
    const work = (async () => {
      // one file after another: a build in several files is only usable once the last one is in
      for (const f of filesOf(m)) await d.fetch({ ...f, dir: d.dir })
      console.info('NOTES', `${m.id} is in: the jobs it was chosen for use it from now on`)
    })().catch((e: unknown) => {
      console.warn(`NOTES ${m.id} did not download`, e)
      problems.set(m.id, e instanceof Error ? e.message : String(e))
    }).finally(() => { working.delete(m.id); d.changed?.() })
    working.set(m.id, work)
    return work
  }

  return {
    /** the model file for a job: the chosen one once it is downloaded, else the one this computer was given */
    pathFor(job: ModelJob = 'summary'): string | undefined {
      const m = chosenFor(job)
      return m && here(m) ? pathOf(m) : d.automaticPath()
    },
    /** the catalog model a job runs with now */
    modelFor(job: ModelJob = 'summary'): CatalogModel | undefined { return byPath(this.pathFor(job)) },
    /** how the model at this path writes; nothing for a file the catalog doesn't know */
    samplingFor(path: string): Sampling | undefined {
      const m = byPath(path)
      if (!m) return undefined
      const r = runtime(m)
      return Object.fromEntries(SAMPLING_KEYS.map(k => [k, r[k]])) as unknown as Sampling
    },
    /** the model in this file is kept off the graphics */
    processorOnly(file: string): boolean { const m = byPath(file); return !!m && runtime(m).processorOnly },
    /** how many times longer than usual the model in this file may take before it counts as stuck */
    patience(file: string): number {
      const m = byPath(file), speed = m && speeds?.get(m.id)
      return speed ? Math.min(MOST_PATIENCE, Math.max(1, WELL_TOK_PER_SEC / speed)) : 1
    },
    /** files of chosen models, here or on their way: never offered for removal as unused, never swept as leftovers */
    inUse(): string[] {
      const c = choices()
      return [...new Set(Object.values(c))].flatMap(id => { const m = byId(id); return m ? filesOf(m).map(f => join(d.dir, f.fileName)) : [] })
    },
    /** choose a model for a job (null: back to the default). false: not a model this computer can run */
    async choose(job: unknown, id: unknown): Promise<boolean> {
      if (!isModelJob(job)) return false
      const next = { ...choices() }
      if (id === null) delete next[job]
      else {
        const m = byId(id), a = m && (await assessed()).find(x => x.model === m)
        if (!m || !a?.choice) return false
        next[job] = m.id
        void download(m)
      }
      d.save({ localModels: Object.keys(next).length ? next : undefined })
      d.changed?.()
      return true
    },
    /** change how a model runs (null: its makers' values again). false: not a model, or values out of range */
    setRuntime(id: unknown, change: unknown): boolean {
      const m = byId(id)
      if (!m) return false
      const all = { ...(d.settings().modelRuntime ?? {}) }
      if (change === null) delete all[m.id]
      else {
        const c = runtimeChange(change)
        if (!c) return false
        const kept = changedFrom(recommended(m), { ...(runtimeChange(all[m.id]) ?? {}), ...c })
        if (Object.keys(kept).length) all[m.id] = kept
        else delete all[m.id]
      }
      d.save({ modelRuntime: Object.keys(all).length ? all : undefined })
      d.changed?.()
      return true
    },
    /** at launch: chosen models that aren't here yet (a download cut short, a file removed) download again */
    resume() { void assessed().catch(() => {}); for (const id of new Set(Object.values(choices()))) { const m = byId(id); if (m && !here(m)) void download(m) } },
    async state(): Promise<ModelChoiceState> {
      const all = await assessed()
      const options: ModelOption[] = all.map(({ model: m, choice, slow }) => {
        const f = fraction(m), problem = problems.get(m.id), r = runtime(m), base = recommended(m)
        return {
          id: m.id, name: m.name, ...(m.description ? { description: m.description } : {}), bytes: Math.round(m.builds[0].sizeGB * 1e9),
          fits: !!choice, slow, ...(choice ? { wordsPerSec: Math.max(0.1, Math.round(choice.estTokPerSec * WORDS_PER_TOKEN * 10) / 10) } : {}),
          onProcessor: r.processorOnly || choice?.device === 'cpu', here: here(m),
          ...(f !== undefined ? { fraction: f } : {}), ...(problem ? { problem } : {}),
          runtime: r, recommended: base, changed: Object.keys(changedFrom(base, r)).length > 0,
        }
      })
      const auto = byPath(d.automaticPath())
      return { options, choices: choices(), ...(auto ? { automatic: { id: auto.id, name: auto.name } } : {}), elsewhere: d.elsewhere() }
    },
  }
}
export type ModelChoice = ReturnType<typeof createModelChoice>
