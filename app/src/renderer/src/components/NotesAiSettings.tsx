import { useEffect, useId, useState } from 'react'
import { t } from '../../../shared/i18n'
import { notesAiName, notesAiTool, sentTo, serverAddress, type NotesAi, type NotesAiKind, type NotesAiState } from '../../../shared/notesAi'
import type { SetupState } from '../../../shared/types'
import { osWords } from '../keys'
import { modelSize, notesPercent } from '../notesSetup'
import { Check, CircleAlert, Download, Globe, Info, LoaderCircle } from './Icons'
import { LoadingContent } from './LoadingContent'
import { SettingsActions, SettingsInfo, SettingsLabel, SettingsSelect, SettingsStatus } from './SettingsKit'

// Claude and ChatGPT by their own names: they run through an app here, but the meeting text goes to their servers
const label = (kind: NotesAiKind) => kind === 'local' ? osWords({ mac: t('Local model on this Mac'), other: t('Local model on this PC') })
  : kind === 'server' ? t('OpenAI-compatible server') : notesAiName({ kind })

/** one plain line on what each choice is */
const about = (kind: NotesAiKind) => ({
  local: () => osWords({ mac: t('Runs on this Mac. Nothing leaves it.'), other: t('Runs on this PC. Nothing leaves it.') }),
  claude: () => osWords({ mac: t('Uses the Claude Code app on this Mac with your Claude account. Yogurt never sees your sign-in.'), other: t('Uses the Claude Code app on this PC with your Claude account. Yogurt never sees your sign-in.') }),
  codex: () => osWords({ mac: t('Uses the Codex app on this Mac with your ChatGPT account. Yogurt never sees your sign-in.'), other: t('Uses the Codex app on this PC with your ChatGPT account. Yogurt never sees your sign-in.') }),
  ollama: () => osWords({ mac: t('Uses {name} on this Mac. Nothing leaves it.', { name: 'Ollama' }), other: t('Uses {name} on this PC. Nothing leaves it.', { name: 'Ollama' }) }),
  lmstudio: () => osWords({ mac: t('Uses {name} on this Mac. Nothing leaves it.', { name: 'LM Studio' }), other: t('Uses {name} on this PC. Nothing leaves it.', { name: 'LM Studio' }) }),
  server: () => t('Any server with an OpenAI-style API, like Ollama, LM Studio or OpenRouter.'),
})[kind]()

/** only when meeting text leaves this computer: where it goes */
function Where({ ai }: { ai: NotesAi }) {
  const to = sentTo(ai)
  if (!to) return null
  return <p data-testid="notes-ai-privacy" className="settings-description settings-row-status">
    <Globe size={13} aria-hidden="true" />
    <span>{'company' in to ? t('Meeting transcripts, summaries and questions go through {app} to {company}.', to) : t('Meeting transcripts, summaries and questions go to {address}.', to)}</span>
  </p>
}

/** switching back to this computer when its model isn't here: what downloads, and how much, before it starts */
function Downloads({ list: [first, later] }: { list: { name: string; bytes: number }[] }) {
  if (!first) return null
  return <p data-testid="notes-ai-downloads" className="settings-description settings-row-status">
    <Download size={13} aria-hidden="true" />
    <span>{osWords({ mac: t('Switching downloads {name} ({size}) to this Mac.', { name: first.name, size: modelSize(first.bytes) }), other: t('Switching downloads {name} ({size}) to this PC.', { name: first.name, size: modelSize(first.bytes) }) })}
      {later && ' ' + t('Then {name} ({size}) downloads in the background.', { name: later.name, size: modelSize(later.bytes) })}</span>
  </p>
}

/** what happened last: checked and in use (with the question about the local models), deleted, or failed */
type Said = { kind: 'using'; name: string; localBytes: number } | { kind: 'freed'; bytes: number }
  | { kind: 'failed'; text: string; signIn?: 'claude' | 'codex'; manual?: string }

/**
 * Settings → Models → AI model: the local model (the default), or another AI found here. Only what this computer has is
 * offered. Switching asks the AI a short question first; main saves it only when it answers. The local models then
 * stay as a backup unless the person deletes them.
 */
export function NotesAiSettings() {
  const id = useId()
  const [state, setState] = useState<NotesAiState>()
  const [draft, setDraft] = useState<NotesAi>()
  const [key, setKey] = useState('')
  const [listed, setListed] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [said, setSaid] = useState<Said>()
  const [setup, setSetup] = useState<SetupState>()
  const refresh = () => window.yogurt.notesAi.state().then(s => { setState(s); setDraft(s.current) })
  useEffect(() => {
    void refresh()
    const off = window.yogurt.setup.onState(setSetup)
    void window.yogurt.setup.state().then(s => setSetup(current => current ?? s))
    return off
  }, [])

  const current = state?.current, pick = draft ?? current
  const url = pick?.kind === 'server' ? serverAddress(pick.url ?? '') : undefined
  // the pick with its address tidied, as it is named and saved
  const tidy = pick && { ...pick, ...(url ? { url } : {}) }
  const changed = !!pick && !!current && (pick.kind !== current.kind || (pick.model ?? '') !== (current.model ?? '') || (pick.kind === 'server' && (url !== current.url || !!key.trim())))
  const listModels = () => { if (pick?.kind === 'server' && url) void window.yogurt.notesAi.models(url, key || undefined).then(setListed, () => setListed([])) }
  useEffect(listModels, [url])

  const choose = (kind: string) => {
    const k = kind as NotesAiKind
    setSaid(undefined); setKey('')
    // what switching back downloads may have changed since (a model downloaded from the list below)
    if (k === 'local') void window.yogurt.notesAi.state().then(setState)
    if (k === current?.kind) { setDraft(current); return }
    const models = k === 'ollama' || k === 'lmstudio' ? state?.models[k] ?? [] : []
    setDraft({ kind: k, ...(models[0] ? { model: models[0] } : {}) })
  }
  const name = tidy && (tidy.kind === 'local' ? '' : notesAiName(tidy) || label(tidy.kind))
  const use = async () => {
    if (!tidy || busy) return
    setBusy(true); setSaid(undefined)
    try {
      const r = await window.yogurt.notesAi.use({ ...tidy, ...(key.trim() ? { key } : {}) })
      if (!r.ok) { setSaid({ kind: 'failed', text: r.error, ...(r.signIn ? { signIn: r.signIn } : {}) }); return }
      if (tidy.kind !== 'local') setSaid({ kind: 'using', name: name!, localBytes: r.localBytes })
      setKey('')
      await refresh()
    } catch { setSaid({ kind: 'failed', text: t("Yogurt couldn't change the notes model.") }) }
    finally { setBusy(false) }
  }
  const deleteLocal = async () => {
    setBusy(true)
    try { setSaid({ kind: 'freed', bytes: await window.yogurt.notesAi.deleteLocal() }) }
    catch { setSaid({ kind: 'failed', text: t('Yogurt couldn’t remove these files.') }) }
    finally { setBusy(false) }
  }
  const signIn = async (kind: 'claude' | 'codex') => {
    const manual = await window.yogurt.notesAi.signIn(kind).catch(() => undefined)
    setSaid(s => s?.kind === 'failed' ? { ...s, ...(manual ? { manual } : {}) } : s)
  }

  const models = pick?.kind === 'ollama' || pick?.kind === 'lmstudio' ? state?.models[pick.kind] ?? [] : []
  const problem = !changed && !said && (state?.problem ?? (current?.kind === 'local' ? setup?.notesError : undefined))
  const downloading = !changed && current?.kind === 'local' && setup?.notesDownloading ? setup.notesFraction ?? 0 : undefined
  const field = (name: string) => `${id}-${name}`
  const switchLabel = !tidy ? '' : tidy.kind === 'local' ? (state?.local.kept ? t('Switch to local model') : t('Download and switch'))
    : tidy.kind === 'server' ? t('Switch to this server') : t('Switch to {name}', { name: name! })
  return <section aria-label={t('AI model')} data-testid="settings-notes-ai">
    <LoadingContent pending={!state} skeleton={<div className="settings-group"><div className="settings-row"><div className="settings-row-copy"><p className="settings-label">{t('AI model')}</p><p className="settings-description">{t('Choose which AI model writes your meeting summaries and answers your questions.')}</p></div></div></div>}>
      {state && pick && tidy && <div className="settings-group">
        <div className="settings-row">
          <div className="settings-row-copy">
            <SettingsLabel htmlFor={field('kind')}>{t('AI model')}</SettingsLabel>
            <p id={`${field('kind')}-description`} className="settings-description">{t('Choose which AI model writes your meeting summaries and answers your questions.')}</p>
          </div>
          <SettingsSelect id={field('kind')} data-testid="notes-ai-choice" aria-describedby={`${field('kind')}-description ${field('about')}`} disabled={busy}
            value={pick.kind} onValueChange={choose} items={state.offered.map(kind => ({ value: kind, label: label(kind) }))} />
          <p id={field('about')} data-testid="notes-ai-about" className="settings-description settings-row-feedback">
            {about(pick.kind)}{pick.kind === 'server' && <SettingsInfo>{t('To use Anthropic or OpenAI with an API key, choose this and enter their API address and your key.')}</SettingsInfo>}
          </p>
        </div>
        {(pick.kind === 'ollama' || pick.kind === 'lmstudio') && <div className="settings-row">
          <div className="settings-row-copy">
            <SettingsLabel htmlFor={field('model')}>{t('Model')}</SettingsLabel>
            {!models.length && <p className="settings-description">{t('No models in {name} yet.', { name: label(pick.kind) })}</p>}
          </div>
          {!!models.length && <SettingsSelect id={field('model')} data-testid="notes-ai-model" disabled={busy} value={pick.model ?? ''}
            onValueChange={model => { setSaid(undefined); setDraft({ ...pick, model }) }} items={[...new Set([...(pick.model ? [pick.model] : []), ...models])].map(m => ({ value: m, label: m }))} />}
        </div>}
        {pick.kind === 'server' && <>
          <div className="settings-row">
            <label htmlFor={field('url')} className="settings-row-copy settings-label">{t('Address')}</label>
            <input id={field('url')} data-testid="notes-ai-url" className="settings-name-field notes-ai-field" type="url" inputMode="url" autoComplete="off" spellCheck={false} disabled={busy}
              placeholder="http://localhost:8080/v1" value={pick.url ?? ''} onChange={e => { setSaid(undefined); setDraft({ ...pick, url: e.target.value }) }} />
          </div>
          <div className="settings-row">
            <label htmlFor={field('key')} className="settings-row-copy settings-label">{t('Key (optional)')}</label>
            <input id={field('key')} data-testid="notes-ai-key" className="settings-name-field notes-ai-field" type="password" autoComplete="off" spellCheck={false} disabled={busy}
              placeholder={current?.hasKey && url === current.url ? '••••••••' : ''} value={key} onChange={e => { setSaid(undefined); setKey(e.target.value) }} onBlur={listModels} />
          </div>
          <div className="settings-row">
            <label htmlFor={field('model')} className="settings-row-copy settings-label">{t('Model')}</label>
            <input id={field('model')} data-testid="notes-ai-server-model" className="settings-name-field notes-ai-field" list={field('models')} autoComplete="off" spellCheck={false} disabled={busy}
              value={pick.model ?? ''} onChange={e => { setSaid(undefined); setDraft({ ...pick, model: e.target.value }) }} />
            <datalist id={field('models')}>{listed.map(m => <option key={m} value={m} />)}</datalist>
          </div>
        </>}
        {(sentTo(tidy) || (changed && said?.kind !== 'failed') || said?.kind === 'using' || said?.kind === 'freed' || problem || downloading !== undefined) && <div className="settings-row">
          <div className="settings-row-copy">
            <Where ai={tidy} />
            {changed && tidy.kind === 'local' && !busy && <Downloads list={state.local.downloads} />}
            {said?.kind === 'using' && <>
              <SettingsStatus data-testid="notes-ai-said"><Check size={14} aria-hidden="true" />{t('Using {name}', { name: said.name })}</SettingsStatus>
            </>}
            {said?.kind === 'freed' && <SettingsStatus data-testid="notes-ai-freed"><Check size={14} aria-hidden="true" />{t('Freed {size}.', { size: modelSize(said.bytes) })}</SettingsStatus>}
            {problem && <SettingsStatus data-testid="notes-ai-problem" role="alert">{problem}</SettingsStatus>}
            {downloading !== undefined && <>
              <SettingsStatus>{t('Downloading · {percent}', { percent: notesPercent(downloading) })}</SettingsStatus>
              <div className="notes-download-progress" role="progressbar" aria-label={label('local')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.floor(downloading * 100)}><span style={{ width: `${Math.floor(downloading * 100)}%` }} /></div>
            </>}
          </div>
          <SettingsActions className="settings-row-actions">
            {changed && said?.kind !== 'failed' && <button type="button" data-testid="notes-ai-use" className="workspace-button primary settings-action" disabled={busy} aria-busy={busy || undefined} onClick={() => void use()}>
              {busy ? <><LoaderCircle size={13} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />{tidy.kind === 'local' ? switchLabel : t('Checking {name}…', { name: name! })}</> : switchLabel}
            </button>}
          </SettingsActions>
        </div>}
        {said?.kind === 'failed' && <div className="settings-row">
          <SettingsStatus role="alert" data-testid="notes-ai-error" className="settings-fn-info notes-ai-banner">
            <CircleAlert size={14} aria-hidden="true" />
            <div>
              <p data-testid="notes-ai-error-text">{said.text}</p>
              {said.manual && <p data-testid="notes-ai-manual">{t('Run “{command}” in a terminal to sign in.', { command: said.manual })}</p>}
              <SettingsActions className="notes-ai-banner-actions">
                {said.signIn && <button type="button" data-testid="notes-ai-sign-in" className="workspace-button settings-action" onClick={() => void signIn(said.signIn!)}>
                  {t('Open {name}', { name: notesAiTool({ kind: said.signIn }) })}</button>}
                <button type="button" data-testid="notes-ai-retry" className="workspace-button settings-action" disabled={busy} onClick={() => void use()}>{t('Try again')}</button>
              </SettingsActions>
            </div>
          </SettingsStatus>
        </div>}
      </div>}
      {said?.kind === 'using' && said.localBytes > 0 && <SettingsStatus data-testid="notes-ai-backup" className="settings-fn-info notes-ai-banner notes-ai-backup">
        <Info size={14} aria-hidden="true" />
        <div>
          <p className="settings-label">{t('Keep the local models as a backup?')}</p>
          <p data-testid="notes-ai-backup-text">{t('Yogurt uses them when {name} can’t be reached. Delete them to free {size}.', { name: said.name, size: modelSize(said.localBytes) })}</p>
          <SettingsActions className="notes-ai-banner-actions">
            <button type="button" data-testid="notes-ai-keep" className="workspace-button settings-action" disabled={busy} onClick={() => setSaid({ ...said, localBytes: 0 })}>{t('Keep')}</button>
            <button type="button" data-testid="notes-ai-delete" className="workspace-button settings-action" disabled={busy} onClick={() => void deleteLocal()}>{t('Delete')}</button>
          </SettingsActions>
        </div>
      </SettingsStatus>}
    </LoadingContent>
  </section>
}
