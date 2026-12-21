import { useEffect, useId, useState } from 'react'
import { t } from '../../../shared/i18n'
import type { TeamProblem, TeamState } from '../../../shared/team'
import { LoadingContent } from './LoadingContent'
import { SettingsDetailLink, SettingsInfo } from './SettingsKit'
import { SettingsToggle } from './SettingsToggle'

/** what went wrong, in words: shared with the Share menu */
export const teamProblemText = (p: TeamProblem): string => p === 'address' ? t('That is not a web address.') : p === 'key' ? t('The team server did not accept this access key.')
  : p === 'storage' ? t('This computer has no keychain to keep the access key in.') : t('The team server did not answer.')

/** Settings → Connections → Team: the team server this computer shares meetings with */
export function TeamSettings({ summary = false }: { summary?: boolean }) {
  const [state, setState] = useState<TeamState | null>()
  const [url, setUrl] = useState(''), [key, setKey] = useState(''), [busy, setBusy] = useState(false)
  // what Connect just said; a problem that came up later is in the state
  const [refused, setRefused] = useState<TeamProblem>()
  const field = useId()
  useEffect(() => {
    let live = true
    void window.yogurt.team.state().then(s => { if (live) setState(s) }, () => { if (live) setState(null) })
    const off = window.yogurt.team.onState(s => { if (live) setState(s) })
    return () => { live = false; off() }
  }, [])
  if (summary) return <SettingsDetailLink section="connections" detail="team" label={t('Team')} description={t('Share meetings with your team through a server you run.')}
    value={state === null ? t('Unavailable') : state && (state.connected ? t('On') : t('Off'))} />
  const run = async (action: () => Promise<TeamState>) => {
    setBusy(true)
    try { const next = await action(); setState(next); return next } catch { setState(null) } finally { setBusy(false) }
  }
  const connect = async () => {
    setRefused(undefined)
    const next = await run(() => window.yogurt.team.connect(url, key))
    if (next?.connected && !next.problem) { setKey(''); setUrl('') } else setRefused(next?.problem)
  }
  const problem = state?.connected ? state.problem : refused
  return (
    <LoadingContent pending={state === undefined} testId="team-loading"><div data-testid="team-settings" className="settings-group">
      {!state?.connected ? <>
        <div className="settings-row">
          <div className="settings-row-copy">
            <span className="settings-label">{t('Share meetings with your team')}</span>
            <SettingsInfo>{t('Meetings you share are kept on the team server as they are, and everyone in the team can read them. Use a server you run, inside your own network.')}</SettingsInfo>
          </div>
        </div>
        <div className="settings-row">
          <label htmlFor={field + 'url'} className="settings-row-copy settings-label">{t('Server address')}</label>
          <input id={field + 'url'} data-testid="team-url" className="settings-name-field notes-ai-field" dir="ltr" autoComplete="off" spellCheck={false} disabled={busy}
            placeholder="http://100.64.0.1:3200" value={url} onChange={e => { setRefused(undefined); setUrl(e.target.value) }} />
        </div>
        <div className="settings-row">
          <label htmlFor={field + 'key'} className="settings-row-copy settings-label">{t('Access key')}</label>
          <input id={field + 'key'} data-testid="team-key" className="settings-name-field notes-ai-field" type="password" dir="ltr" autoComplete="off" spellCheck={false} disabled={busy}
            value={key} onChange={e => { setRefused(undefined); setKey(e.target.value) }} onKeyDown={e => { if (e.key === 'Enter' && url.trim() && key.trim()) void connect() }} />
        </div>
        <div className="settings-row">
          <span className="settings-row-copy settings-description" role="status" data-testid="team-problem">{problem ? teamProblemText(problem) : ''}</span>
          <button data-testid="team-connect" className="workspace-button" disabled={busy || !url.trim() || !key.trim()} onClick={() => void connect()}>{t('Connect')}</button>
        </div>
      </> : <>
        <div className="settings-row">
          <div className="settings-row-copy">
            <span className="settings-label" data-testid="team-who">{state.name ? t('Connected as {name}', { name: state.name }) : t('Connected')}</span>
            <span className="settings-description block" dir="ltr" data-testid="team-where">{state.url}</span>
            {problem && <span className="settings-description block" role="status" data-testid="team-problem">{teamProblemText(problem)}</span>}
          </div>
          <button data-testid="team-disconnect" className="workspace-button" disabled={busy} onClick={() => void run(() => window.yogurt.team.disconnect())}>{t('Disconnect')}</button>
        </div>
        <div className="settings-row">
          <div className="settings-row-copy">
            <span className="settings-label">{t('Share new meetings with the team')}</span>
            <SettingsInfo>{t('Each meeting you record from now on is shared once it ends and its notes are written. You can take one back from its Share menu.')}</SettingsInfo>
          </div>
          <SettingsToggle data-testid="team-auto" role="switch" aria-checked={state.auto} aria-label={t('Share new meetings with the team')} className="settings-toggle"
            onClick={() => { void run(() => window.yogurt.team.setOptions({ auto: !state.auto })) }}><span className="settings-toggle-knob" /></SettingsToggle>
        </div>
        <div className="settings-row">
          <div className="settings-row-copy">
            <span className="settings-label">{t('Show the transcript live')}</span>
            <SettingsInfo>{t('While a shared meeting records, its transcript appears on the team server as it is written. Anyone on your network with the meeting’s link can read along.')}</SettingsInfo>
          </div>
          <SettingsToggle data-testid="team-live" role="switch" aria-checked={state.live} aria-label={t('Show the transcript live')} className="settings-toggle"
            onClick={() => { void run(() => window.yogurt.team.setOptions({ live: !state.live })) }}><span className="settings-toggle-knob" /></SettingsToggle>
        </div>
        <div className="settings-row">
          <div className="settings-row-copy">
            <span className="settings-label" data-testid="team-counts">{t('Shared by you: {mine}. From the team: {theirs}.', { mine: state.shared, theirs: state.received })}</span>
            <SettingsInfo>{t('Disconnecting leaves what you shared on the server. To take a meeting back, stop sharing it first.')}</SettingsInfo>
          </div>
          <button data-testid="team-open-live" className="workspace-button" onClick={() => window.yogurt.nav.go('/team-live')}>{t('Open live transcripts')}</button>
        </div>
      </>}
    </div></LoadingContent>
  )
}
