import { useCallback, useEffect, useState } from 'react'
import { t } from '../../../shared/i18n'
import { MODEL_JOBS, SAMPLING_KEYS, SAMPLING_LIMITS, type ModelChoiceState, type ModelJob, type ModelOption, type ModelRuntime } from '../../../shared/modelChoice'
import { modelSize, notesPercent } from '../notesSetup'
import { SettingsActions, SettingsInfo, SettingsLabel, SettingsSelect, SettingsStatus } from './SettingsKit'
import { SettingsToggle } from './SettingsToggle'

/** the select's value for "no model of its own" */
const DEFAULT = '-'
const jobLabel = (job: ModelJob) => ({ summary: t('Summaries'), ask: t('Ask'), small: t('Titles and folder suggestions') })[job]
const samplingLabel = (key: keyof typeof SAMPLING_LIMITS) => ({
  temperature: t('Temperature'), topP: t('Top-p'), topK: t('Top-k'), minP: t('Min-p'),
  repeatPenalty: t('Repeat penalty'), presencePenalty: t('Presence penalty'),
})[key]

/**
 * Settings → Models: which of this computer's models writes summaries, answers Ask and does the small jobs, and how
 * each model runs. A model that fits in memory can be chosen even when it is slow here; the row then says how slow.
 */
export function ModelChoiceSettings() {
  const [state, setState] = useState<ModelChoiceState>()
  const [failed, setFailed] = useState(false)
  const [tuning, setTuning] = useState<string>()
  const refresh = useCallback(async () => {
    try { setState(await window.yogurt.modelChoice.state()) } catch { /* shown again at the next change */ }
  }, [])
  useEffect(() => { void refresh(); return window.yogurt.modelChoice.onChanged(() => void refresh()) }, [refresh])
  // a download's progress, while there is one
  const downloading = !!state?.options.some(o => o.fraction !== undefined)
  useEffect(() => {
    if (!downloading) return
    const timer = setInterval(() => void refresh(), 1000)
    return () => clearInterval(timer)
  }, [downloading, refresh])
  if (!state) return null

  const fitting = state.options.filter(o => o.fits)
  const tooBig = state.options.filter(o => !o.fits)
  const byId = (id?: string) => state.options.find(o => o.id === id)
  const act = async (work: () => Promise<boolean>) => {
    setFailed(false)
    try { if (!await work()) setFailed(true) } catch { setFailed(true) }
    await refresh()
  }
  const optionLabel = (o: ModelOption) => {
    const name = `${o.name} · ${modelSize(o.bytes)}`
    return o.slow ? t('{model} (slow here)', { model: name }) : name
  }
  const tuned = byId(tuning) ?? byId(state.choices.summary) ?? byId(state.automatic?.id) ?? fitting[0]

  return <section aria-labelledby="model-choice-heading" data-testid="settings-model-choice">
    <div className="settings-models-heading">
      <h2 id="model-choice-heading" className="settings-section-heading">{t('Which model does what')}</h2>
    </div>
    {state.elsewhere && <SettingsStatus>{t('These choices apply when this computer writes the notes.')}</SettingsStatus>}
    {failed && <SettingsStatus role="alert">{t('Yogurt couldn’t save that. Try again.')}</SettingsStatus>}
    <div className="settings-group">
      {MODEL_JOBS.map(job => {
        const id = `model-choice-${job}`
        const chosen = byId(state.choices[job])
        const fallback = job === 'summary'
          ? (state.automatic ? t('Automatic ({name})', { name: state.automatic.name }) : t('Automatic'))
          : t('Same as summaries')
        return <div key={job} className="settings-row settings-model-row">
          <div className="settings-row-copy">
            <SettingsLabel htmlFor={id}>{jobLabel(job)}</SettingsLabel>
            {chosen && !chosen.here && chosen.fraction !== undefined && <SettingsStatus data-testid={`${id}-progress`}>
              {t('Downloading · {percent}', { percent: notesPercent(chosen.fraction) })} · {t('Used once it has downloaded.')}
            </SettingsStatus>}
            {chosen && !chosen.here && chosen.fraction === undefined && chosen.problem && <SettingsStatus role="alert">
              {t('{name} didn’t download.', { name: chosen.name })}{' '}
              <button className="workspace-button settings-action" onClick={() => void act(() => window.yogurt.modelChoice.choose(job, chosen.id))}>{t('Try again')}</button>
            </SettingsStatus>}
            {chosen?.slow && <SettingsStatus data-testid={`${id}-slow`} className="settings-model-slow">
              {chosen.onProcessor
                ? t('{name} runs on the processor here, at about {n} words a second. A summary can take many minutes.', { name: chosen.name, n: String(chosen.wordsPerSec ?? 1) })
                : t('{name} writes about {n} words a second here. A summary can take many minutes.', { name: chosen.name, n: String(chosen.wordsPerSec ?? 1) })}
            </SettingsStatus>}
          </div>
          <SettingsSelect id={id} data-testid={id} value={chosen?.id ?? DEFAULT}
            items={[{ value: DEFAULT, label: fallback }, ...fitting.map((o, i) => ({ value: o.id, label: optionLabel(o), divider: i === 0 }))]}
            onValueChange={value => void act(() => window.yogurt.modelChoice.choose(job, value === DEFAULT ? null : value))} />
        </div>
      })}
    </div>
    {!!tooBig.length && <p className="settings-description settings-model-note" data-testid="model-choice-too-big">
      {t('Not offered here, because they need more memory: {names}', { names: tooBig.map(o => o.name).join(', ') })}
    </p>}

    {tuned && <>
      <div className="settings-models-heading">
        <h2 id="model-runtime-heading" className="settings-section-heading">{t('How each model runs')}</h2>
      </div>
      <div className="settings-group" data-testid="settings-model-runtime">
        <div className="settings-row">
          <div className="settings-row-copy">
            <SettingsLabel htmlFor="model-runtime-model">{t('Model')}</SettingsLabel>
            <SettingsInfo id="model-runtime-description">{t('Each model starts with the values its makers recommend. What you change here is kept for that model.')}</SettingsInfo>
          </div>
          <SettingsSelect id="model-runtime-model" data-testid="model-runtime-model" aria-describedby="model-runtime-description" value={tuned.id}
            items={fitting.map(o => ({ value: o.id, label: o.name }))} onValueChange={setTuning} />
        </div>
        {SAMPLING_KEYS.map(key => <RuntimeNumber key={`${tuned.id}-${key}`} id={`model-runtime-${key}`} label={samplingLabel(key)} limit={SAMPLING_LIMITS[key]}
          value={tuned.runtime[key]} recommended={tuned.recommended[key]}
          onSave={value => act(() => window.yogurt.modelChoice.setRuntime(tuned.id, { [key]: value }))} />)}
        <div className="settings-row">
          <div className="settings-row-copy">
            <SettingsLabel htmlFor="model-runtime-processor">{t('Run on the processor only')}</SettingsLabel>
            <SettingsInfo id="model-runtime-processor-description">{t('Graphics built into the processor can be slower than the processor itself. The model loads again when this changes.')}</SettingsInfo>
          </div>
          <SettingsToggle id="model-runtime-processor" data-testid="model-runtime-processor" role="switch" aria-checked={tuned.runtime.processorOnly} aria-describedby="model-runtime-processor-description"
            className="settings-toggle" onClick={() => act(() => window.yogurt.modelChoice.setRuntime(tuned.id, { processorOnly: !tuned.runtime.processorOnly }))}>
            <span className="settings-toggle-knob" />
          </SettingsToggle>
        </div>
        {tuned.changed && <div className="settings-row">
          <div className="settings-row-copy"><SettingsStatus>{t('Changed from the recommended values.')}</SettingsStatus></div>
          <SettingsActions><button data-testid="model-runtime-reset" className="workspace-button settings-action"
            onClick={() => void act(() => window.yogurt.modelChoice.setRuntime(tuned.id, null))}>{t('Use recommended values')}</button></SettingsActions>
        </div>}
      </div>
    </>}
  </section>
}

/** One sampling value: typed, saved when the field is left or Enter is pressed, put back when it isn't a value the model can take */
function RuntimeNumber({ id, label, limit, value, recommended, onSave }: { id: string; label: string; limit: { min: number; max: number; step: number; whole?: true }
  value: ModelRuntime[keyof typeof SAMPLING_LIMITS]; recommended: number; onSave(value: number): Promise<void> }) {
  const [text, setText] = useState(String(value))
  useEffect(() => { setText(String(value)) }, [value])
  const commit = () => {
    const n = Number(text.replace(',', '.'))
    if (text.trim() === '' || !Number.isFinite(n) || n < limit.min || n > limit.max || (limit.whole && !Number.isInteger(n))) { setText(String(value)); return }
    if (n !== value) void onSave(n)
  }
  return <div className="settings-row">
    <div className="settings-row-copy">
      <SettingsLabel htmlFor={id}>{label}</SettingsLabel>
      {value !== recommended && <SettingsStatus>{t('Recommended: {value}', { value: String(recommended) })}</SettingsStatus>}
    </div>
    <input id={id} data-testid={id} aria-labelledby={`${id}-label`} className="settings-name-field settings-model-number" type="number" inputMode="decimal"
      min={limit.min} max={limit.max} step={limit.step} value={text} onChange={e => setText(e.target.value)} onBlur={commit}
      onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }} />
  </div>
}
