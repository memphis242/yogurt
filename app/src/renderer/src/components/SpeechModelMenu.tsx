import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import type { SpeechModelInfo } from '../../../shared/cliProtocol'
import { language, t } from '../../../shared/i18n'
import { usePopoverPresence } from '../motion'
import { ActionTooltip } from './ActionTooltip'
import { Check, ChevronDown } from './Icons'
import { PopupLayer } from './PopupLayer'
import { Modal, ModalClose } from './Modal'
import { toasts } from './TrashToast'

/** The model for another reading of this meeting's saved recording. */
export function SpeechModelMenu({ id, current, disabled, transcribe }: { id: string; current?: string | null; disabled: boolean; transcribe: (model: string) => Promise<boolean> }) {
  const [models, setModels] = useState<SpeechModelInfo[]>([])
  const [open, setOpen] = useState<false | 'pointer' | 'keyboard'>(false)
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState<SpeechModelInfo>()
  const [closing, setClosing] = useState(false)
  const starting = useRef(false)
  const presence = usePopoverPresence(open)
  const root = useRef<HTMLDivElement>(null), menu = useRef<HTMLDivElement>(null), button = useRef<HTMLButtonElement>(null)
  const request = useRef(0)
  const load = useCallback(async () => {
    const revision = ++request.current
    try { const list = await window.yogurt.transcript.models(); if (revision === request.current) setModels(list) }
    catch { if (revision === request.current) toasts.add({ type: 'error', title: t("Yogurt couldn't make that change. Try again.") }) }
  }, [])
  useEffect(() => { void load(); return () => { request.current++ } }, [id, load])
  useEffect(() => {
    if (!open) return
    const away = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node) && !menu.current?.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', away)
    return () => document.removeEventListener('mousedown', away)
  }, [open])
  useEffect(() => { if (disabled) setOpen(false) }, [disabled])
  const mountMenu = useCallback((el: HTMLDivElement | null) => {
    menu.current = el
    if (!open || !el) return
    const selected = el.querySelector<HTMLButtonElement>('[aria-checked="true"]:not(:disabled)') ?? el.querySelector<HTMLButtonElement>('button:not(:disabled)')
    selected?.focus({ preventScroll: true }); selected?.scrollIntoView({ block: 'nearest' })
  }, [open, models])
  const choose = (model: SpeechModelInfo) => {
    if (model.unavailable || busy || disabled) return
    setOpen(false); button.current?.focus({ preventScroll: true })
    starting.current = false; setClosing(false); setConfirm(model)
  }
  const run = async () => {
    if (!confirm || disabled || busy || closing || starting.current) return
    starting.current = true; setBusy(true)
    let accepted = false
    try { accepted = await transcribe(confirm.id); if (accepted) setClosing(true) }
    finally { if (!accepted) starting.current = false; setBusy(false) }
  }
  const onKey = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'Tab') { setOpen(false); button.current?.focus({ preventScroll: true }); return }
    if (!['Escape', 'ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
    e.preventDefault(); e.stopPropagation()
    if (e.key === 'Escape') { setOpen(false); button.current?.focus(); return }
    const rows = [...(menu.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])]
    const at = rows.indexOf(document.activeElement as HTMLButtonElement)
    switch (e.key) {
      case 'Home': rows[0]?.focus(); break
      case 'End': rows.at(-1)?.focus(); break
      case 'ArrowDown': rows[(at + 1) % rows.length]?.focus(); break
      case 'ArrowUp': rows[(at - 1 + rows.length) % rows.length]?.focus(); break
    }
  }
  const checked = (model: SpeechModelInfo) => current ? model.id === current : !!model.default
  const name = current ? current.split(', ').map(id => models.find(m => m.id === id)?.name ?? id).join(', ') : t('Speech model')
  const size = (bytes: number) => `${new Intl.NumberFormat(language(), { maximumFractionDigits: 1 }).format(bytes / 1e6)} MB`
  return <div ref={root} className="relative flex min-w-0 items-center">
    {confirm && <Modal testId="speech-model-confirm" role="alertdialog"
      title={t('Transcribe again with {model}?', { model: confirm.name })}
      description={[t('Yogurt will listen to this recording again with this model and replace the transcript when it is ready, keeping the current transcript until then.'),
        ...(!confirm.installed ? [t('The model downloads first ({size}).', { size: size(confirm.bytes) })] : [])].join(' ')}
      onCancel={() => setConfirm(undefined)} busy={busy} closing={closing}>
      <div className="modal-actions">
        <button data-testid="speech-model-confirm-yes" data-dialog-focus className="modal-button primary" disabled={busy || closing} onClick={() => void run()}>{t('Transcribe again')}</button>
        <ModalClose data-dialog-cancel data-testid="speech-model-confirm-no" className="workspace-button" disabled={busy}>{t('Not now')}</ModalClose>
      </div>
    </Modal>}
    <ActionTooltip label={t('Speech model')}><button type="button" ref={button} data-testid="speech-model-chip" aria-label={t('Speech model')} aria-haspopup="menu" aria-expanded={!!open} disabled={disabled || busy}
      onClick={e => { if (!open) void load(); setOpen(o => o ? false : e.detail > 0 ? 'pointer' : 'keyboard') }}
      className="bar-btn flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-xs leading-5 text-muted hover:text-ink aria-expanded:text-ink">
      <span className="truncate">{name}</span><ChevronDown size={11} aria-hidden="true" className="shrink-0" />
    </button></ActionTooltip>
    {presence.value && <PopupLayer anchor={button} offset={4}>
      <div ref={mountMenu} {...presence.props} data-anchor="end" role="menu" aria-label={t('Speech model')} onKeyDown={onKey} className="menu-entry workspace-menu">
        <div className="workspace-menu-options max-h-72">
          {models.map(model => <button type="button" key={model.id} role="menuitemradio" aria-checked={checked(model)} disabled={!!model.unavailable} title={model.unavailable ? t('Unavailable: {reason}', { reason: model.unavailable }) : undefined}
            onClick={() => void choose(model)} className="workspace-menu-row">
            <span className="min-w-0"><span className="block truncate">{model.name}</span><span className="block text-xs text-muted tabular-nums">{model.installed ? t('On this computer') : t('Downloads {size}', { size: size(model.bytes) })}</span></span>
            <Check size={15} aria-hidden="true" className={`ms-auto shrink-0 ${checked(model) ? '' : 'invisible'}`} />
          </button>)}
        </div>
      </div>
    </PopupLayer>}
  </div>
}
