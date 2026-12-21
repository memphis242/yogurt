import { ActionTooltip } from './ActionTooltip'
import { DirectionProvider } from '@base-ui/react/direction-provider'
import { Menu } from '@base-ui/react/menu'
import { retryToast, toasts } from './TrashToast'
import { Copy, Check, CircleAlert, FileDown, Link, ShareTray, Users } from './Icons'
import { ShareDialog } from './ShareDialog'
import { useCallback, useEffect, useRef, useState } from 'react'
import { dirOf, language, t } from '../../../shared/i18n'
import { command, keys, onMac, pressed } from '../keys'
import { flushOpenNotes } from '../noteAutosave'
import { shareTarget } from '../../../shared/exportNotes'
import type { NoteStatus } from '../../../shared/types'
import type { SharedLink } from '../../../shared/sharing'
import type { TeamMeetingState } from '../../../shared/team'
import { useBoundaryTime } from '../dates'
import { PopupLayer } from './PopupLayer'
import { summaryActivityLabel } from '../summaryPresentation'

type Feedback = { text: string; kind: 'copied' | 'saved' | 'notice' | 'error' }

/** Shared links opens a meeting with its link dialog already up: the meeting's Share menu shows it from its first frame, until it closes */
let linkDialogFor: string | undefined
export function openWithLinkDialog(id: string) { linkDialogFor = id; window.yogurt.nav.go(`/note/${id}`) }

/** Link, copy and export share one entry. Saving before use protects the latest edits. */
export function ShareMenu({ id, shown, status, summaryLabel, hasEnhanced, hasNotes, hasTranscript, trashed, beforeUse }: { id: string; shown: 'mine' | 'enhanced'; status: NoteStatus; summaryLabel?: string; hasEnhanced: boolean; hasNotes: boolean; hasTranscript: boolean; trashed: boolean; beforeUse: () => Promise<boolean> }) {
  const [sharing, setSharing] = useState(() => linkDialogFor === id)
  const [open, setOpen] = useState(false)
  const [said, setSaid] = useState<Feedback>()
  const button = useRef<HTMLButtonElement>(null)
  const destination = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const target = shareTarget(shown, status, hasEnhanced)
  const [linkState, setLinkState] = useState<{ id: string; share?: SharedLink; failed?: boolean }>()
  const [entering, setEntering] = useState(false)
  const currentLink = linkState?.id === id ? linkState : undefined
  const now = useBoundaryTime(currentLink?.share?.expiresAt)
  const linked = currentLink?.share?.status === 'live' && currentLink.share.expiresAt > now
  useEffect(() => {
    let active = true, sequence = 0
    const load = async () => {
      const request = ++sequence
      try {
        // Menu state needs only public metadata; link secrets stay behind an explicit action.
        const links = await window.yogurt.share.list()
        if (active && request === sequence) setLinkState({ id, share: links.filter(link => link.meetingId === id).sort((a, b) => b.createdAt - a.createdAt)[0] })
      } catch { if (active && request === sequence) setLinkState({ id, failed: true }) }
    }
    void load()
    const off = window.yogurt.share.onChange(load)
    return () => { active = false; off() }
  }, [id, open])

  // the team server (Settings → Connections → Team): nothing shows unless this computer is connected to one
  const [team, setTeam] = useState<{ id: string } & TeamMeetingState>()
  const teamNow = team?.id === id && team.connected ? team : undefined
  useEffect(() => {
    let active = true
    const load = () => { void window.yogurt.team.meeting(id).then(next => { if (active) setTeam({ id, ...next }) }, () => { if (active) setTeam(undefined) }) }
    load()
    const offMeetings = window.yogurt.team.onMeetings(load), offState = window.yogurt.team.onState(load)
    return () => { active = false; offMeetings(); offState() }
  }, [id, open])

  const say = useCallback((text: string, kind: Feedback['kind'] = 'notice') => {
    setSaid({ text, kind })
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setSaid(undefined), 2000)
  }, [])
  // a message belongs to the note it was said in
  useEffect(() => {
    destination.current = false; setSaid(undefined); setOpen(false); setSharing(linkDialogFor === id)
    if (linkDialogFor !== id) linkDialogFor = undefined
    return () => clearTimeout(timer.current)
  }, [id])

  const { side, fellBack } = target
  const summaryWriting = shareTarget('enhanced', status, hasEnhanced).writing
  const summaryReason = summaryWriting ? summaryLabel ?? summaryActivityLabel('summarizing') : undefined
  const createReason = !currentLink ? t('Loading…') : trashed ? t('This note is no longer available to share.') : undefined
  const copyLinkReason = currentLink?.share?.problem === 'storage' ? t('Unavailable') : undefined
  const copy = useCallback(async (what: 'notes' | 'transcript', selected = shown) => {
    const { side, writing, fellBack } = shareTarget(selected, status, hasEnhanced)
    // the notes are still coming in: what is on screen is not whole, so nothing is copied
    if (what === 'notes' && writing) { say(summaryReason ?? summaryActivityLabel('summarizing')!); return }
    if (what === 'notes' && !await beforeUse().catch(() => false)) { say(t("Couldn't save your latest changes. Try again before copying."), 'error'); return }
    const r = await window.yogurt.share.copy(id, what, side).catch(() => 'failed')
    say(r === 'failed' ? t("Couldn't copy. Try again.") : r === 'nothing' ? t('Nothing to copy yet') : what === 'notes' && fellBack ? t('Copied your notes') : t('Copied'),
      r === 'failed' ? 'error' : r === 'nothing' ? 'notice' : 'copied')
  }, [id, shown, status, hasEnhanced, beforeUse, say, summaryReason])
  const exporting = useRef(false)
  const save = async (retry = false) => {
    if (exporting.current) return
    const toastId = 'share-export-error-' + id
    toasts.close(toastId)
    const failed = (message: string) => retryToast(toastId, message, 'share-export-retry', () => save(true), 'share-export-error')
    setSaid(undefined)
    if (summaryWriting) { say(summaryReason ?? summaryActivityLabel('summarizing')!); return }
    exporting.current = true
    try {
      const saved = await beforeUse()
      // The mounted note reports its own save failure in the persistent retry bar.
      if (!saved && button.current?.isConnected) return
      if (!saved || (retry && !await flushOpenNotes())) { failed(t("Couldn't save your latest changes.")); return }
      if (retry) {
        const current = await window.yogurt.notes.get(id)
        if (shareTarget('enhanced', current.status, current.enhanced != null).writing) {
          say(summaryReason ?? summaryActivityLabel('summarizing')!)
          return
        }
      }
      const r = await window.yogurt.share.save(id, side)
      if (r === 'saved') say(fellBack ? t('Saved your notes') : t('Saved'), 'saved')
      else if (r === 'failed') failed(t("Couldn't save the file"))
    } catch { failed(t("Couldn't save the file")) }
    finally { exporting.current = false }
  }
  const openDialog = () => { destination.current = true; setOpen(false) }
  const finishTransition = (isOpen: boolean) => {
    if (isOpen) { setEntering(false); return }
    if (!destination.current) return
    destination.current = false
    // Let the menu finish restoring focus before the dialog takes it.
    button.current?.focus({ preventScroll: true })
    showDialog()
  }
  const showDialog = () => {
    void beforeUse().then(saved => { if (saved) setSharing(true); else say(t("Couldn't save your latest changes. Try again before sharing."), 'error') }).catch(() => say(t("Couldn't save your latest changes. Try again before sharing."), 'error'))
  }
  const copyLink = async () => {
    try {
      const result = await window.yogurt.share.copyLink(id)
      setLinkState({ id, share: result.share })
      say(result.copied ? t('Copied') : t("Couldn't copy. Try again."), result.copied ? 'copied' : 'error')
    } catch { say(t("Couldn't copy. Try again."), 'error') }
  }

  const shareWithTeam = async () => {
    try {
      // the latest edits go with it
      if (!teamNow?.shared && !await beforeUse()) { say(t("Couldn't save your latest changes. Try again before sharing."), 'error'); return }
      const next = teamNow?.shared ? await window.yogurt.team.unshare(id) : await window.yogurt.team.share(id)
      setTeam({ id, ...next })
      say(next.shared ? t('Shared with your team') : t('No longer shared with your team'), next.shared ? 'saved' : 'notice')
    } catch { say(t("Couldn't reach the team server. Try again."), 'error') }
  }
  const saveCopy = async () => {
    try { const copy = await window.yogurt.team.saveCopy(id); say(copy ? t('Saved a copy to your meetings') : t("Couldn't save a copy. Try again."), copy ? 'saved' : 'error') }
    catch { say(t("Couldn't save a copy. Try again."), 'error') }
  }
  const copyLive = async () => {
    try { const copied = await window.yogurt.team.copyLive(id); say(copied ? t('Copied') : t("Couldn't copy. Try again."), copied ? 'copied' : 'error') }
    catch { say(t("Couldn't copy. Try again."), 'error') }
  }

  useEffect(() => {
    const key = (e: globalThis.KeyboardEvent) => {
      // Shift copies the notes, Option (Alt) the transcript. AltGr also reports Ctrl and Alt on Windows, and there it types a letter.
      if (e.repeat || !command(e) || (onMac() && e.ctrlKey) || e.shiftKey === e.altKey || e.getModifierState?.('AltGraph')) return
      // With Option held a Mac's C key types another letter, so that press is matched by its key. Elsewhere a press that
      // types another letter (Ctrl+Alt is AltGr on Windows) is that letter, not the shortcut.
      if (e.altKey && onMac() ? pressed(e) !== 'KeyC' : e.key.toLowerCase() !== 'c') return
      e.preventDefault()
      void copy(e.altKey ? 'transcript' : 'notes')
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [copy])

  const copied = said?.kind === 'copied'
  return (
    <DirectionProvider direction={dirOf(language())}><div data-testid="share-group" className="share-group relative flex items-center gap-0.5">
      <span role="status" aria-live="polite" aria-atomic="true" className="sr-only">{said?.text}</span>
      {/* Feedback does not resize the titlebar controls or compete with the centered wordmark. */}
      <PopupLayer anchor={button}>
      <span data-testid="share-said" data-tone={said?.kind} aria-hidden="true"
        className={`pointer-events-none flex w-max max-w-[min(280px,calc(100vw-48px))] items-start gap-1.5 rounded-md text-xs text-muted ${said ? 'border border-line bg-float px-2.5 py-1.5 shadow-[var(--shadow-soft)]' : ''}`}>
        {said && <>
          {(said.kind === 'copied' || said.kind === 'saved') && <Check data-testid="share-success" size={12} aria-hidden="true" className="mt-px shrink-0" />}
          {said.kind === 'error' && <CircleAlert size={12} aria-hidden="true" className="mt-px shrink-0 text-danger" />}
          {said.text}
        </>}
      </span>
      </PopupLayer>
      <Menu.Root modal={false} open={open} highlightItemOnHover={!entering} onOpenChangeComplete={finishTransition} onOpenChange={next => {
        setOpen(next); setEntering(next)
        if (next) destination.current = false
      }}>
      <ActionTooltip visibleText=":scope > span"><Menu.Trigger aria-label={t('Share')} ref={button} data-testid="share-button" data-state={copied ? 'copied' : 'idle'} aria-haspopup="menu" aria-expanded={open} className="ghost-btn">
        <ShareTray size={14} aria-hidden="true" /><span>{t('Share')}</span>
      </Menu.Trigger></ActionTooltip>
      <Menu.Portal>
        <Menu.Positioner side="bottom" align="end" sideOffset={8} collisionPadding={12} positionMethod="fixed" className="z-[80] no-drag">
        <Menu.Popup data-testid="share-menu" aria-label={t('Share')} className="menu-entry workspace-menu share-menu"
          data-suppress-hover={entering || undefined} onPointerMove={event => {
            if (entering && (event.movementX || event.movementY)) setEntering(false)
          }} finalFocus={destination.current ? false : undefined}>
          {linked ? <>
            <Menu.Item data-testid="share-copy-link" label={t('Copy link')} disabled={!!copyLinkReason} aria-description={copyLinkReason} title={copyLinkReason}
              onClick={() => void copyLink()}><Copy size={15} aria-hidden="true" /><span>{t('Copy link')}</span></Menu.Item>
            <Menu.Item data-testid="share-link-settings" label={t('Link settings…')} onClick={openDialog}>
              <Link size={15} aria-hidden="true" /><span>{t('Link settings…')}</span>
            </Menu.Item>
          </> : <Menu.Item data-testid="share-create-link" label={currentLink?.failed ? t('Link settings…') : t('Create link…')} disabled={!!createReason} aria-description={createReason} title={createReason}
            onClick={openDialog}><Link size={15} aria-hidden="true" /><span>{currentLink?.failed ? t('Link settings…') : t('Create link…')}</span></Menu.Item>}
          {teamNow ? <>
            <Menu.Separator className="workspace-menu-divider" />
            {teamNow.from !== undefined ? <>
              <Menu.Item data-testid="share-team-from" disabled label={t('Shared by {name}', { name: teamNow.from })}><Users size={15} aria-hidden="true" /><span>{t('Shared by {name}', { name: teamNow.from })}</span></Menu.Item>
              <Menu.Item data-testid="share-team-copy" label={t('Save a local copy')} disabled={trashed} onClick={() => void saveCopy()}><Copy size={15} aria-hidden="true" /><span>{t('Save a local copy')}</span></Menu.Item>
            </> : teamNow.copyOf !== undefined
              ? <Menu.Item data-testid="share-team-copy-of" disabled label={t('Local copy of {name}’s meeting', { name: teamNow.copyOf })}><Users size={15} aria-hidden="true" /><span>{t('Local copy of {name}’s meeting', { name: teamNow.copyOf })}</span></Menu.Item>
              : <Menu.Item data-testid="share-team" label={teamNow.shared ? t('Stop sharing with team') : t('Share with team')} disabled={trashed} onClick={() => void shareWithTeam()}>
                <Users size={15} aria-hidden="true" /><span>{teamNow.shared ? t('Stop sharing with team') : t('Share with team')}</span>
              </Menu.Item>}
            {teamNow.liveLink && <Menu.Item data-testid="share-team-live" label={t('Copy live transcript link')} onClick={() => void copyLive()}>
              <Copy size={15} aria-hidden="true" /><span>{t('Copy live transcript link')}</span>
            </Menu.Item>}
          </> : <></>}
          <Menu.Separator className="workspace-menu-divider" />
          <Menu.Item data-testid="share-copy-summary" label={t('Copy summary')} disabled={summaryWriting || !hasEnhanced} aria-description={summaryReason} title={summaryReason}
            onClick={() => void copy('notes', 'enhanced')}>
            <Copy size={15} aria-hidden="true" /><span>{t('Copy summary')}</span>{side === 'enhanced' && <kbd>{keys('⌘⇧C')}</kbd>}
          </Menu.Item>
          <Menu.Item data-testid="share-copy-notes" label={t('Copy my notes')} disabled={!hasNotes} onClick={() => void copy('notes', 'mine')}>
            <Copy size={15} aria-hidden="true" /><span>{t('Copy my notes')}</span>{side === 'mine' && <kbd>{keys('⌘⇧C')}</kbd>}
          </Menu.Item>
          <Menu.Item data-testid="share-copy-transcript" label={t('Copy transcript')} disabled={!hasTranscript} onClick={() => void copy('transcript')}>
            <Copy size={15} aria-hidden="true" /><span>{t('Copy transcript')}</span><kbd>{keys('⌘⌥C')}</kbd>
          </Menu.Item>
          <Menu.Separator className="workspace-menu-divider" />
          <Menu.Item data-testid="share-export" className="share-export" label={t('Download a copy…')} disabled={summaryWriting} aria-description={summaryReason} title={summaryReason} onClick={() => void save()}>
            <FileDown size={15} aria-hidden="true" /><span>{t('Download a copy…')}</span>
          </Menu.Item>
        </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
      </Menu.Root>
      {sharing && <ShareDialog id={id} onClose={() => { linkDialogFor = undefined; setSharing(false); button.current?.focus() }} />}
    </div></DirectionProvider>
  )
}
