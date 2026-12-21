import { useEffect, useState } from 'react'
import { t } from '../../../shared/i18n'
import type { LocalModel, MissingModel, ModelBlock, ModelInventory } from '../../../shared/models'
import { osWords } from '../keys'
import { modelSize, notesPercent } from '../notesSetup'
import { NotesAiSettings } from './NotesAiSettings'
import { ModelChoiceSettings } from './ModelChoiceSettings'
import { LoadingContent } from './LoadingContent'
import { Modal, ModalClose } from './Modal'
import { InlineError } from './InlineError'
import { SettingsStatus, titleOnOverflow } from './SettingsKit'

const modelName = (model: LocalModel) => model.id === 'unfinished' ? t('Unfinished downloads') : model.name
const blockedCopy = (reason: ModelBlock) => ({
  'in-use': t('Yogurt is using this model, so it can’t be removed.'),
  downloading: t('This download needs to finish before you can remove it.'),
  busy: t('Yogurt is preparing models, so they can’t be removed yet.'),
})[reason]

export function ModelsSettings() {
  const [inventory, setInventory] = useState<ModelInventory>()
  const [failed, setFailed] = useState(false)
  const [selected, setSelected] = useState<LocalModel>()
  useEffect(() => {
    let stopped = false, timer: ReturnType<typeof setTimeout>
    const refresh = async () => {
      try {
        const next = await window.yogurt.models.list()
        if (!stopped) { setInventory(next); setFailed(false) }
      } catch { if (!stopped) setFailed(true) }
      finally { if (!stopped) timer = setTimeout(() => void refresh(), 1000) }
    }
    void refresh()
    return () => { stopped = true; clearTimeout(timer) }
  }, [])
  // A confirmation stays current if a download finishes or a model becomes needed while it is open.
  const confirming = selected && (inventory?.models.find(m => m.id === selected.id) ?? selected)
  return <><NotesAiSettings /><ModelChoiceSettings /><section aria-labelledby="models-heading" data-testid="settings-models">
    <div className="settings-models-heading">
      <h2 id="models-heading" className="settings-section-heading">{osWords({ mac: t('On this Mac'), other: t('On this PC') })}</h2>
      {inventory && <span className="settings-description settings-model-size">{t('{size} on disk', { size: modelSize(inventory.bytes) })}</span>}
    </div>
    {failed && <SettingsStatus role="alert">{t('Yogurt couldn’t read the model files.')}</SettingsStatus>}
    <LoadingContent pending={!inventory && !failed} skeleton={<div className="settings-group"><div className="settings-row"><div className="settings-row-copy"><p className="settings-label">{t('Models')}</p><p className="settings-description">{t('Writes summaries and answers questions.')}</p></div></div></div>}>
      {inventory && <div className="settings-group">
        {inventory.models.length ? inventory.models.map(model => {
          const name = modelName(model)
          const progress = model.fraction === undefined ? undefined : Math.floor(model.fraction * 100)
          return <div key={model.id} className="settings-row settings-model-row">
            <div className="settings-row-copy">
              <p className="settings-label settings-model-name" onMouseEnter={titleOnOverflow}>{name}</p>
              <p className="settings-description">{t(model.purpose)}</p>
              <SettingsStatus className="settings-model-size">{modelSize(model.bytes)}{model.inUse ? <> · {t('In use')}</> : model.backup ? <> · {t('Backup')}</> : model.blocked === 'busy' ? <> · {t('Preparing…')}</> : null}</SettingsStatus>
              {progress !== undefined && <>
                <SettingsStatus>{t('Downloading · {percent}', { percent: notesPercent(model.fraction!) })}</SettingsStatus>
                <div className="notes-download-progress" role="progressbar" aria-label={name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}>
                  <span style={{ width: `${progress}%` }} />
                </div>
              </>}
            </div>
            {!model.blocked && <button className="workspace-button settings-action" aria-label={t('Remove {name}', { name })} onClick={() => setSelected(model)}>{t('Remove')}</button>}
          </div>
        }) : <p className="settings-row settings-description">{t('No downloaded models on this computer.')}</p>}
      </div>}
    </LoadingContent>
    {!!inventory?.missing.length && <NotHere models={inventory.missing} />}
    {confirming && <RemoveModel model={confirming} onCancel={() => setSelected(undefined)} onRemoved={() => {
      setInventory(current => current && { ...current, models: current.models.filter(m => m.id !== confirming.id), bytes: current.bytes - confirming.bytes })
      setSelected(undefined)
    }} />}
  </section></>
}

/** Models this computer would use that aren't here: each downloads on its own, then shows above with its progress */
function NotHere({ models }: { models: MissingModel[] }) {
  const [asked, setAsked] = useState<string[]>([])
  const [failed, setFailed] = useState(false)
  const download = async (id: string) => {
    setAsked(a => [...a, id]); setFailed(false)
    try { if (!await window.yogurt.models.download(id)) throw new Error('not downloaded') }
    catch { setFailed(true); setAsked(a => a.filter(x => x !== id)) }
  }
  return <section aria-labelledby="models-missing-heading" data-testid="settings-models-missing">
    <div className="settings-models-heading">
      <h2 id="models-missing-heading" className="settings-section-heading">{osWords({ mac: t('Not on this Mac'), other: t('Not on this PC') })}</h2>
    </div>
    {failed && <SettingsStatus role="alert">{t('Yogurt couldn’t start the download. Try again.')}</SettingsStatus>}
    <div className="settings-group">
      {models.map(model => <div key={model.id} className="settings-row settings-model-row">
        <div className="settings-row-copy">
          <p className="settings-label settings-model-name" onMouseEnter={titleOnOverflow}>{model.name}</p>
          <p className="settings-description">{t(model.purpose)}</p>
          <SettingsStatus className="settings-model-size">{modelSize(model.bytes)}</SettingsStatus>
        </div>
        <button data-testid="model-download" className="workspace-button settings-action" disabled={asked.includes(model.id)} aria-label={t('Download {name}', { name: model.name })}
          onClick={() => void download(model.id)}>{t('Download')}</button>
      </div>)}
    </div>
  </section>
}

function RemoveModel({ model, onCancel, onRemoved }: { model: LocalModel; onCancel(): void; onRemoved(): void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const remove = async () => {
    setBusy(true); setError(undefined)
    try {
      const result = await window.yogurt.models.remove(model.id)
      if (result === 'removed' || result === 'missing') { onRemoved(); return }
      setError(result === 'failed' ? t('Yogurt couldn’t remove these files.') : blockedCopy(result))
    } catch { setError(t('Yogurt couldn’t remove these files.')) }
    finally { setBusy(false) }
  }
  return <Modal testId="model-remove-confirm" role="alertdialog" title={t('Remove “{name}”?', { name: modelName(model) })}
    description={model.blocked ? blockedCopy(model.blocked) : model.id === 'unfinished'
      ? t('Your models keep working, and unfinished downloads restart if needed.')
      : t('Your current models keep working, and Yogurt downloads this one again if needed.')}
    onCancel={onCancel} busy={busy}>
    {error && <InlineError testId="model-remove-error" className="inline-error-in-dialog"><span>{error}</span></InlineError>}
    <div className="modal-actions">
      {!model.blocked && <button className="modal-button danger" disabled={busy} onClick={() => void remove()}>{busy ? t('Removing…') : t('Remove')}</button>}
      <ModalClose data-dialog-cancel className="workspace-button" disabled={busy}>{model.blocked ? t('Close') : t('Cancel')}</ModalClose>
    </div>
  </Modal>
}
