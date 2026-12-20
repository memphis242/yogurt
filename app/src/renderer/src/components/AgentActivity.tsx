import { ThinkingDots } from './ThinkingDots'
import { tx } from '../i18n'
import { useThinkingWord } from '../useThinkingWord'
import { useEffect, useState } from 'react'
import { stepText, STEP_EVERY_MS } from '../../../shared/agentAskStep'
import { agentStepText, type AgentStep } from '../../../shared/askAgent'
import type { ConversationTurn, LibrarySource } from '../../../shared/types'
import { language, moreItems, t } from '../../../shared/i18n'
import { ChevronRight, FileText } from './Icons'

type OpenSource = (source: LibrarySource) => void
const CALL_NAMED_AFTER_MS = 600
const duration = (ms: number) => new Intl.NumberFormat(language(), { style: 'unit', unit: 'second', unitDisplay: 'short', maximumFractionDigits: 1 }).format(ms / 1000)

// Only a successful summary or transcript read counts. A search can list meetings we never opened.
function finishedActivity(steps: AgentStep[]) {
  const read = new Map<string, string>()
  let result: AgentStep | undefined
  for (const step of steps) {
    if (step.call && step.call.status !== 'done') continue
    if ('count' in step) result = step
    if (step.kind !== 'summary' && step.kind !== 'transcript') continue
    if (step.meetings?.length) {
      for (const meeting of step.meetings) read.set(meeting.meetingId, meeting.title)
    } else read.set(`title:${step.title}`, step.title) // older saved reads have only a title
  }
  if (read.size) {
    const title = read.values().next().value?.trim() || t('Untitled meeting')
    return read.size > 1 ? t('Read {title} {others}', { title, others: moreItems(read.size - 1) }) : t('Read {title}', { title })
  }
  const last = result ?? steps.at(-1)
  return last ? agentStepText(last) : t('Meeting activity')
}

const chipLimit = 3

// Prefer chips on search results. A meeting beyond the visible results still needs a link on its first read.
function redundantReadChips(steps: AgentStep[]) {
  const linked = new Set<string>()
  const reads = steps.map(step => {
    const meetings = step.meetings ?? []
    if ('title' in step && meetings.length === 1 && step.title && step.title === meetings[0].title
      && step.call?.status !== 'error' && step.call?.status !== 'cancelled') return meetings[0].meetingId
    for (const meeting of meetings.slice(0, chipLimit)) linked.add(meeting.meetingId)
  })
  return reads.map(id => {
    if (!id) return false
    if (linked.has(id)) return true
    linked.add(id)
    return false
  })
}

export function AgentToolCall({ step, onSource, live, hideChip }: { step: AgentStep; onSource: OpenSource; live: boolean; hideChip?: boolean }) {
  const status = step.call?.status ?? (step.kind === 'failed' ? 'error' : 'done')
  const meetings = step.meetings ?? []
  const shown = hideChip ? [] : meetings.slice(0, chipLimit)
  const count = 'count' in step ? Math.max(meetings.length, step.count) : meetings.length
  return <li className="agent-call" data-state={status}>
    <p className={live && status === 'running' ? 'chat-step' : undefined}>{agentStepText(step)}</p>
    {!!shown.length && <div className="agent-meetings">{shown.map(meeting => <button key={meeting.meetingId} type="button" className="agent-meeting" title={meeting.title || t('Untitled meeting')} onClick={() => onSource({ ...meeting, n: 0, atMs: null })}>
      <FileText size={13} /><span>{meeting.title || t('Untitled meeting')}</span>
      <time dateTime={new Date(meeting.startedAt).toISOString()}>{new Intl.DateTimeFormat(language(), { year: 'numeric', month: 'short', day: 'numeric' }).format(meeting.startedAt)}</time>
    </button>)}{count > shown.length && <span>{moreItems(count - shown.length)}</span>}</div>}
  </li>
}

export function AskActionCard({ id, turn }: { id: string; turn: ConversationTurn }) {
  const step = turn.steps?.find(s => s.action)
  const action = step?.action
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  if (!step || !action) return null
  const asking = step.call?.needsApproval && step.call.status === 'pending'
  if (step.call?.status === 'dismissed') return <p role="status" className="text-xs text-muted">{t('Meeting not moved.')}</p>
  if (action.kind === 'move' && !asking && step.call?.status !== 'done') return null
  const respond = async (choice: 'approve' | 'dismiss' | 'undo') => {
    setBusy(true); setError(undefined)
    try {
      const saved = choice === 'undo' ? await window.yogurt.conversations.undoAction(id, turn.id)
        : await window.yogurt.conversations.decideAction(id, turn.id, choice === 'approve')
      if (!saved) setError(t("Yogurt couldn't make that change."))
    } catch { setError(t("Yogurt couldn't make that change. Try again.")) }
    finally { setBusy(false) }
  }
  const description = () => {
    if (action.kind === 'move') {
      const folder = <bdi>{action.folderName}</bdi>
      return <>
        {step.meetings?.[0] && <p className="text-xs text-muted"><bdi>{step.meetings[0].title || t('Untitled meeting')}</bdi></p>}
        {asking ? tx('Move to {folder}?', { folder }) : action.undone ? t('Move undone.') : tx('Moved to {folder}.', { folder })}
      </>
    }
    // After Undo the title the meeting has now comes last.
    const before = action.before.title || t('Untitled meeting')
    const [from, to] = action.undone ? [action.title, before] : [before, action.title]
    return <>
      <p className="text-xs text-muted">{action.undone ? t('Rename undone.') : t('Renamed meeting.')}</p>
      <bdi className="text-muted">{from}</bdi> <span aria-hidden="true" className="inline-block rtl:rotate-180">→</span> <bdi>{to}</bdi>
    </>
  }
  return <div className="flex flex-wrap items-center gap-3 rounded-lg border border-line bg-card px-3 py-2 text-[13px]">
    <div className="min-w-0 flex-1 basis-28 [overflow-wrap:anywhere]" role="status">
      {description()}
      {error && (asking || turn.canUndo) && <p className="text-danger">{error}</p>}
    </div>
    {asking ? <>
      <button type="button" className="workspace-button primary" disabled={busy} onClick={() => respond('approve')}>{t('Move')}</button>
      <button type="button" className="workspace-button" disabled={busy} onClick={() => respond('dismiss')}>{t('Not now')}</button>
    </> : turn.canUndo && <button type="button" className="workspace-button" disabled={busy} onClick={() => respond('undo')}>{t('Undo')}</button>}
  </div>
}

/** One native disclosure per answer keeps explicit expansion and keyboard focus through streaming updates. */
export function AgentActivity({ turn, onSource, answerVisible = !!turn.answer }: { turn: ConversationTurn; onSource: OpenSource; answerVisible?: boolean }) {
  const steps = turn.steps ?? []
  const running = turn.status === 'answering'
  const [clock, setClock] = useState(() => Date.now())
  useEffect(() => {
    if (!running) return
    setClock(Date.now())
    const timer = setInterval(() => setClock(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [running, turn.id, turn.startedAt])
  const elapsed = running ? Math.max(0, clock - (turn.startedAt ?? clock)) : steps[0]?.runDurationMs
  const current = steps.at(-1)
  const active = running && current?.call?.status === 'running'
  // A quick read would flash its title over the thinking word and back; a call names itself once it runs a moment.
  const runningCall = active ? current!.call!.id : undefined
  const [namedCall, setNamedCall] = useState<string>()
  useEffect(() => {
    if (!runningCall) return
    const timer = setTimeout(() => setNamedCall(runningCall), CALL_NAMED_AFTER_MS)
    return () => clearTimeout(timer)
  }, [runningCall])
  const named = active && namedCall === runningCall
  const thinking = useThinkingWord(`${turn.id}/${turn.startedAt ?? ''}`, running && !turn.answer && !named && (!!steps.length || !turn.step || turn.step.kind === 'thinking'))
  const tick = Math.floor((elapsed ?? 0) / STEP_EVERY_MS)
  const label = turn.status === 'failed' ? t("Yogurt couldn't answer that.") : turn.status === 'stopped' ? t('Stopped')
    : !running ? finishedActivity(steps) : turn.answer ? t('Writing the answer…')
      : named ? agentStepText(current!) : steps.length || !turn.step || turn.step.kind === 'thinking' ? thinking : stepText(turn.step, tick)
  const dots = running && !answerVisible && <ThinkingDots />
  const time = elapsed !== undefined && <span className="agent-duration" aria-hidden={running || undefined}>{!running && ' · '}{duration(running ? Math.floor(elapsed / 1000) * 1000 : elapsed)}</span>
  if (!steps.length) return running ? <p className="chat-progress">{dots}<span data-testid="chat-step" className="chat-step" role="status">{label}</span>{time}</p> : null
  const hideChip = redundantReadChips(steps)
  return <div className="agent-activity">
    <span className="sr-only" role="status">{label}{!running && elapsed !== undefined ? ` · ${duration(elapsed)}` : ''}</span>
    <details className="agent-timeline">
      <summary><ChevronRight size={12} className="agent-chevron" />{dots}<span className={running ? 'chat-step' : undefined}>{label}</span>{time}</summary>
      <ol>{steps.map((step, i) => <AgentToolCall key={step.call ? `call-${step.call.id}` : `step-${i}`} step={step} onSource={onSource} live={!!active && step === current} hideChip={hideChip[i]} />)}</ol>
    </details>
  </div>
}
