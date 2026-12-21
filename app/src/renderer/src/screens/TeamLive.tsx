import { useEffect, useRef, useState } from 'react'
import { t } from '../../../shared/i18n'
import type { TeamLiveEvent, TeamLiveLine, TeamLiveSession } from '../../../shared/team'
import { LoadingContent } from '../components/LoadingContent'
import { InlineError } from '../components/InlineError'

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

/** /team-live: what the team is recording now, from the team server; /team-live/<id>: one of them, read-only */
export function TeamLive({ id }: { id?: string }) {
  return id ? <Watch key={id} id={id} /> : <LiveList />
}

function LiveList() {
  const [live, setLive] = useState<TeamLiveSession[]>(), [failed, setFailed] = useState(false)
  useEffect(() => {
    let alive = true
    const load = () => { void window.yogurt.team.liveList().then(rows => { if (alive) { setLive(rows); setFailed(false) } }, () => { if (alive) setFailed(true) }) }
    load()
    const timer = setInterval(load, 10_000)
    return () => { alive = false; clearInterval(timer) }
  }, [])
  return <div className="native-folder" data-testid="team-live-list"><div className="native-library">
    <h1>{t('Live from your team')}</h1>
    {failed && <InlineError testId="team-live-error" retry={() => { setFailed(false); void window.yogurt.team.liveList().then(setLive, () => setFailed(true)) }} />}
    <LoadingContent pending={!live && !failed} testId="team-live-loading">
      {live && (live.length ? <ul>{live.map(s => <li key={s.id} className="native-meeting-row" data-testid="team-live-row">
        <button className="native-meeting-link" onClick={() => window.yogurt.nav.go(`/team-live/${s.id}`)}><span className="meeting-content"><span className="meeting-description">
          <strong>{s.title || t('Untitled meeting')}</strong>
          <span>{s.ended ? t('{name} · started {time} · ended', { name: s.owner, time: clock(s.startedAt) }) : t('{name} · started {time} · recording', { name: s.owner, time: clock(s.startedAt) })}</span>
        </span></span></button>
      </li>)}</ul> : <p className="links-empty" data-testid="team-live-none">{t('Nobody on your team is sharing a meeting live right now.')}</p>)}
    </LoadingContent>
  </div></div>
}

type View = { session?: TeamLiveSession; lines: Map<string, TeamLiveLine>; partial: { mine: boolean; text: string } | null; notes: string; summary: string | null
  status: 'connecting' | 'live' | 'ended' | 'reconnecting' | 'gone' | 'denied' }

function Watch({ id }: { id: string }) {
  const [view, setView] = useState<View>({ lines: new Map(), partial: null, notes: '', summary: null, status: 'connecting' })
  const [tab, setTab] = useState<'transcript' | 'notes' | 'summary'>('transcript')
  const [said, setSaid] = useState<string>()
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => window.yogurt.team.watch(id, (e: TeamLiveEvent) => setView(v => {
    switch (e.kind) {
      case 'snapshot': return { session: e.session, lines: new Map(e.lines.map(l => [l.key, l])), partial: e.partial, notes: e.notes, summary: e.summary, status: e.session.ended ? 'ended' : 'live' }
      case 'lines': { const lines = new Map(v.lines); for (const l of e.lines) lines.set(l.key, l); return { ...v, lines, partial: null } }
      case 'partial': return { ...v, partial: e.partial }
      case 'notes': return { ...v, notes: e.notes, summary: e.summary }
      case 'title': return { ...v, session: v.session && { ...v.session, title: e.title } }
      case 'ended': return { ...v, partial: null, status: 'ended' }
      case 'resumed': return { ...v, status: 'live' }
      case 'closed': return { ...v, status: 'reconnecting' }
      case 'gone': return { ...v, status: 'gone' }
      case 'denied': return { ...v, status: 'denied' }
    }
  })), [id])
  // keep to the newest words, unless the person scrolled up to read
  const lines = [...view.lines.values()].sort((a, b) => a.startMs - b.startMs)
  useEffect(() => {
    const el = box.current
    if (el && tab === 'transcript' && el.scrollHeight - el.scrollTop - el.clientHeight < 120) el.scrollTop = el.scrollHeight
  }, [lines.length, view.partial, tab])
  const owner = view.session?.owner ?? ''
  const who = (l: { mine: boolean; speaker?: string | null }) => l.mine ? owner : l.speaker || t('Others')
  const save = async () => {
    try { const copy = await window.yogurt.team.saveLiveCopy(id); setSaid(copy ? t('Saved a copy to your meetings') : t("Couldn't save a copy. Try again.")) }
    catch { setSaid(t("Couldn't save a copy. Try again.")) }
  }
  const status = view.status === 'live' ? t('Recording') : view.status === 'ended' ? t('The recording has ended') : view.status === 'reconnecting' ? t('Connection lost. Connecting again…')
    : view.status === 'gone' ? t('This meeting isn’t live. It may have ended more than an hour ago.') : view.status === 'denied' ? t('The team server did not accept this access key.') : t('Connecting…')
  return <div className="native-folder" data-testid="team-live-watch"><div className="native-library" ref={box}>
    <button className="ghost-btn settings-back" onClick={() => window.yogurt.nav.go('/team-live')}>{t('Live from your team')}</button>
    <h1 data-testid="team-live-title">{view.session?.title || t('Untitled meeting')}</h1>
    <p className="trash-note" role="status" data-testid="team-live-status" data-status={view.status}>
      {view.session ? t('Shared by {name}, started {time}', { name: owner, time: clock(view.session.startedAt) }) + ' · ' : ''}{status}
    </p>
    {view.session && <div className="links-tools"><div className="links-controls">
      <div className="citation-tabs links-tabs" role="tablist" aria-label={t('Shown')}>
        {(['transcript', 'notes', 'summary'] as const).map(k => <button key={k} role="tab" data-testid={`team-live-tab-${k}`} aria-selected={tab === k} onClick={() => setTab(k)}>
          {k === 'transcript' ? t('Transcript') : k === 'notes' ? t('Notes') : t('Summary')}</button>)}
      </div>
      <button className="workspace-button" data-testid="team-live-save" onClick={() => void save()}>{t('Save a local copy')}</button>
    </div><span className="settings-description" role="status" data-testid="team-live-said">{said ?? ''}</span></div>}
    <section role="tabpanel" data-testid="team-live-panel" className="team-live-panel">
      {tab === 'transcript' ? <>
        {lines.map((l, i) => <p key={l.key} className="team-live-line" data-testid="team-live-line">
          {(i === 0 || who(lines[i - 1]) !== who(l)) && <span className="team-live-who">{who(l)}</span>}{l.text}
        </p>)}
        {view.partial?.text && <p className="team-live-line team-live-partial" data-testid="team-live-partial"><span className="team-live-who">{who(view.partial)}</span>{view.partial.text}</p>}
        {view.session && !lines.length && !view.partial?.text && <p className="links-empty">{t('Nothing has been said yet.')}</p>}
      </> : <div className="team-live-text" data-testid={`team-live-${tab}`}>
        {(tab === 'notes' ? view.notes : view.summary) || <span className="links-empty">{tab === 'notes' ? t('No notes yet.') : t('The summary is written once the recording ends.')}</span>}
      </div>}
    </section>
  </div></div>
}
