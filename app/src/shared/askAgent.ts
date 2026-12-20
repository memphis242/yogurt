import { t, language } from './i18n'

// A move is only a proposal until the exact folder link has been created and given a moveId.
export type AskAction =
  | { kind: 'rename'; meetingId: string; before: Pick<import('../main/store').Meeting, 'title' | 'titleSource'>; title: string; undone?: boolean }
  | { kind: 'move'; meetingId: string; folderId: string; folderName: string; moveId?: string; undone?: boolean
    /** the meeting's folder suggestion before the move settled it: Undo puts it back */ suggestion?: 'pending' }
export type AgentMeeting = { meetingId: string; title: string; startedAt: number }
export type AgentCallState = { id: string; name: string; status: 'running' | 'pending' | 'dismissed' | 'done' | 'error' | 'cancelled'; startedAt: number; durationMs?: number; query?: string; needsApproval: boolean }
export type AgentStep = ({ kind: 'rename' } | { kind: 'move'; folderChoiceFor?: string } | { kind: 'found'; count: number } | { kind: 'summary' | 'transcript'; title: string } | { kind: 'words' | 'meaning'; query: string; count: number } | { kind: 'limit' | 'failed' | 'shortened' }) & { action?: AskAction; period?: { from: number; to: number }; runDurationMs?: number; call?: AgentCallState; meetings?: AgentMeeting[] }
export function agentStepText(step: AgentStep): string {
  if (step.call?.status === 'cancelled') return t('Stopped')
  if (step.kind === 'move') {
    if (step.folderChoiceFor || step.call?.status === 'dismissed' || step.call?.status === 'done' && !step.action) return t('Meeting not moved.')
    if (step.call?.status === 'error') return t("Yogurt couldn't make that change.")
    if (step.action?.kind !== 'move') return t('Add to folder')
    // The activity line keeps what Ask did; only the card says it was undone.
    const folder = step.action.folderName
    return step.call?.status === 'done' ? t('Moved to {folder}.', { folder }) : t('Move to {folder}?', { folder })
  }
  if (step.kind === 'rename') {
    if (step.call?.status === 'error') return t("Yogurt couldn't make that change.")
    return step.call?.status === 'running' ? t('Renaming meeting…') : t('Renamed meeting.')
  }
  if (step.call?.status === 'error') return t('That search could not finish.')
  if (step.call?.status === 'running') return step.kind === 'summary' || step.kind === 'transcript'
    ? t('Reading {title}…', { title: step.title || t('Untitled meeting') }) : t('Searching your meetings…')
  switch (step.kind) {
    case 'found': return t('Found {count} meetings.', { count: step.count }) + (step.period ? ' ' + new Intl.DateTimeFormat(language(), { month: 'short', day: 'numeric', year: 'numeric' }).formatRange(new Date(step.period.from), new Date(step.period.to - 1)) : '')
    case 'summary': return t('Read the summary of {title}.', { title: step.title })
    case 'transcript': return t('Read part of the transcript of {title}.', { title: step.title })
    case 'words': return t('Searched for “{query}” and found {count} meetings.', { query: step.query, count: step.count })
    case 'meaning': return t('Searched by meaning and found {count} meetings.', { count: step.count })
    case 'shortened': return t('Summaries were shortened to fit.')
    case 'limit': return t('Answering from what was found.')
    case 'failed': return t('That search could not finish.')
  }
}

/** A call keeps its place as its result arrives; older saved steps have no call identity. */
export function recordAgentStep(steps: AgentStep[], step: AgentStep): AgentStep[] {
  const index = step.call ? steps.findIndex(s => s.call?.id === step.call!.id) : -1
  return index < 0 ? [...steps, step] : steps.map((s, i) => i === index ? step : s)
}
