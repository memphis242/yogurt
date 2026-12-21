/** why the team server can't be used right now. address: not a web address; key: the server refused the access key;
 * storage: this computer has no keychain to keep the key in; network: no answer */
export type TeamProblem = 'address' | 'key' | 'storage' | 'network'
export type TeamState = { connected: boolean; url?: string; name?: string; members?: string[]
  /** new meetings are shared without asking */ auto: boolean
  /** the transcript of a shared meeting shows on the server while it records */ live: boolean
  problem?: TeamProblem; shared: number; received: number; syncedAt?: number }
/** One meeting and the team. from: who shared it (a copy of theirs, kept in step with theirs). copyOf: a local copy
 * saved from someone's shared meeting, kept as it was. liveLink: opens its live transcript */
export type TeamMeetingState = { connected: boolean; shared: boolean; from?: string; copyOf?: string; liveLink?: string }
/** A transcript being shown live on the team server */
export type TeamLiveSession = { id: string; title: string; owner: string; startedAt: number; ended: boolean }
export type TeamLiveLine = { key: string; startMs: number; speaker: string | null; mine: boolean; text: string }
/** What the in-app viewer is told, in order: a snapshot, then changes. gone: it isn't live (or was forgotten); closed:
 * the connection dropped and is being made again; denied: the server refused this computer's key */
export type TeamLiveEvent =
  | { kind: 'snapshot'; session: TeamLiveSession; lines: TeamLiveLine[]; partial: { mine: boolean; text: string } | null; notes: string; summary: string | null }
  | { kind: 'lines'; lines: TeamLiveLine[] } | { kind: 'partial'; partial: { mine: boolean; text: string } | null }
  | { kind: 'notes'; notes: string; summary: string | null } | { kind: 'title'; title: string } | { kind: 'ended' } | { kind: 'resumed' }
  | { kind: 'gone' } | { kind: 'closed' } | { kind: 'denied' }
export type TeamOptions = { auto?: boolean; live?: boolean }
