import { useState, type ReactNode } from 'react'
import { DEFAULT_FOLDER_APPEARANCE, type FolderAppearance } from '../../../shared/folderAppearance'
import { FolderChoices, FolderGlyph } from './FolderAppearance'
import type { Folder } from '../../../shared/types'
import { t } from '../../../shared/i18n'
import { Modal, ModalClose } from './Modal'
import { folderRows, moveTargets, subtree } from '../../../shared/folderTree'

/**
 * Naming a folder: a new one (then onDone gets it, so a note can go straight in), or renaming one. Return saves,
 * Escape or Cancel keeps things as they were.
 */
export function FolderName({ folder, parent, onDone }: { folder?: Folder; parent?: Folder; onDone: (made?: Folder) => void }) {
  const [appearance, setAppearance] = useState<FolderAppearance>(folder ?? DEFAULT_FOLDER_APPEARANCE)
  const [name, setName] = useState(folder?.name ?? '')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const save = async () => {
    if (!name.trim() || busy) return
    setBusy(true); setFailed(false)
    try {
      if (folder) { await window.yogurt.folders.rename(folder.id, name); onDone() }
      else {
        const made = await window.yogurt.folders.create(name, appearance, parent?.id)
        if (!made) throw new Error('Folder not created')
        onDone(made)
      }
    } catch { setFailed(true); setBusy(false) }
  }
  return (
    <Modal testId="folder-name" title={folder ? t('Rename folder') : parent ? t('New folder in “{name}”', { name: parent.name }) : t('New folder')}
      description={folder ? undefined : t('A meeting can be in more than one folder.')}
      onCancel={() => onDone()} busy={busy}>
      <form onSubmit={(e) => { e.preventDefault(); void save() }}>
        <div className="people-add-field mx-5 mb-4 flex h-9 items-center gap-2 rounded-md border border-line bg-card px-2.5">
          <FolderGlyph appearance={appearance} size={15} />
          <input data-dialog-focus data-testid="folder-name-input" value={name} onChange={(e) => setName(e.target.value)} maxLength={200}
            placeholder={t('Folder name')} aria-label={t('Folder name')}
            className="h-full min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-muted" />
        </div>
        {!folder && <FolderChoices value={appearance} onChange={setAppearance} disabled={busy} />}
        {failed && <p className="modal-error" role="alert">{folder ? t("Couldn't rename this folder.") : t("Couldn't create this folder.")}</p>}
        <div className="modal-actions">
          <button data-testid="folder-name-save" type="submit" disabled={busy || !name.trim()} className="modal-button primary">{folder ? t('Rename') : t('Create folder')}</button>
          <ModalClose data-testid="folder-name-cancel" type="button" data-dialog-cancel disabled={busy} className="workspace-button">{t('Cancel')}</ModalClose>
        </div>
      </form>
    </Modal>
  )
}

/** Deleting a folder, Cancel first: only the folder goes, its meetings stay in Meetings */
export function DeleteFolder({ folder, nested = false, onDone }: { folder: Folder; nested?: boolean; onDone: (deleted: boolean) => void }) {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const yes = async () => {
    setBusy(true); setFailed(false)
    try { await window.yogurt.folders.delete(folder.id); onDone(true) } catch { setFailed(true); setBusy(false) }
  }
  return (
    <Modal testId="folder-delete-confirm" role="alertdialog" title={t('Delete “{name}”?', { name: folder.name })}
      description={nested ? t('Only the folder is deleted. Its meetings stay in Meetings, and the folders inside it move up a level.') : t('Only the folder is deleted. Its meetings stay in Meetings.')} onCancel={() => onDone(false)} busy={busy}>
      {failed && <p className="modal-error" role="alert">{t("Couldn't delete this folder.")}</p>}
      <div className="modal-actions">
        <button data-testid="folder-delete-yes" onClick={() => void yes()} disabled={busy} className="modal-button danger">{t('Delete folder')}</button>
        <ModalClose data-testid="folder-delete-cancel" data-dialog-cancel disabled={busy} className="workspace-button">{t('Cancel')}</ModalClose>
      </div>
    </Modal>
  )
}

export function FolderAppearanceDialog({ folder, onDone }: { folder: Folder; onDone: () => void }) {
  const [appearance, setAppearance] = useState<FolderAppearance>({ icon: folder.icon, color: folder.color })
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const save = async () => {
    if (busy) return
    setBusy(true); setFailed(false)
    try {
      if (!await window.yogurt.folders.appearance(folder.id, appearance)) throw new Error('Folder not saved')
      onDone()
    } catch { setFailed(true); setBusy(false) }
  }
  return <Modal testId="folder-appearance" title={t('Change icon')} onCancel={onDone} busy={busy}>
    <div className="folder-appearance-preview"><span className="folder-preview-tile" data-folder-color={appearance.color}><FolderGlyph appearance={appearance} size={23} /></span><strong>{folder.name}</strong></div>
    <FolderChoices value={appearance} onChange={setAppearance} disabled={busy} />
    {failed && <p className="modal-error" role="alert">{t("Couldn't change this folder's icon.")}</p>}
    <div className="modal-actions">
      <button data-testid="folder-appearance-save" onClick={() => void save()} disabled={busy} className="modal-button primary">{t('Save')}</button>
      <ModalClose data-dialog-cancel disabled={busy} className="workspace-button">{t('Cancel')}</ModalClose>
    </div>
  </Modal>
}

/**
 * Moving a folder into another one, or to the top level. Its subfolders and meetings go with it; the folders inside it
 * aren't offered, since it can't go inside itself.
 */
export function MoveFolder({ folder, folders, onDone }: { folder: Folder; folders: Folder[]; onDone: () => void }) {
  const [to, setTo] = useState<string>(folder.parentId ?? '')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const allowed = new Set(moveTargets(folders, folder.id).map((f) => f.id))
  const inside = subtree(folders, folder.id)
  const rows = folderRows(folders).filter((r) => allowed.has(r.folder.id) || inside.has(r.folder.id))
  const save = async () => {
    if (busy) return
    if (to === (folder.parentId ?? '')) { onDone(); return }
    setBusy(true); setFailed(false)
    try {
      if (!await window.yogurt.folders.move(folder.id, to || null)) throw new Error('Folder not moved')
      onDone()
    } catch { setFailed(true); setBusy(false) }
  }
  const option = (id: string, depth: number, label: ReactNode, disabled = false) =>
    <label key={id || 'top'} className="folder-move-option" data-disabled={disabled} style={{ paddingInlineStart: `${10 + depth * 16}px` }}>
      <input type="radio" name="folder-move" value={id} checked={to === id} disabled={disabled || busy} onChange={() => setTo(id)}
        data-testid={id ? `folder-move-${id}` : 'folder-move-top'} />
      {label}
    </label>
  return <Modal testId="folder-move" title={t('Move “{name}”', { name: folder.name })}
    description={t('Its meetings and the folders inside it move with it.')} onCancel={onDone} busy={busy}>
    <form onSubmit={(e) => { e.preventDefault(); void save() }}>
      <div className="folder-move-list" role="radiogroup" aria-label={t('Move to')}>
        {option('', 0, <span>{t('Top level')}</span>)}
        {rows.map((r) => option(r.folder.id, r.depth + 1,
          <><FolderGlyph appearance={r.folder} size={14} /><span>{r.folder.name}</span></>, !allowed.has(r.folder.id)))}
      </div>
      {failed && <p className="modal-error" role="alert">{t("Couldn't move this folder.")}</p>}
      <div className="modal-actions">
        <button data-testid="folder-move-save" type="submit" disabled={busy} className="modal-button primary">{t('Move')}</button>
        <ModalClose data-dialog-cancel type="button" disabled={busy} className="workspace-button">{t('Cancel')}</ModalClose>
      </div>
    </form>
  </Modal>
}
