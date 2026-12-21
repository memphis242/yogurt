/** why the team server can't be used right now. address: not a web address; key: the server refused the access key;
 * storage: this computer has no keychain to keep the key in; network: no answer */
export type TeamProblem = 'address' | 'key' | 'storage' | 'network'
export type TeamState = { connected: boolean; url?: string; name?: string; members?: string[]
  /** new meetings are shared without asking */ auto: boolean
  /** the transcript of a shared meeting shows on the server while it records */ live: boolean
  problem?: TeamProblem; shared: number; received: number; syncedAt?: number }
/** One meeting and the team. from: who shared it (a copy of theirs). liveLink: opens its live transcript */
export type TeamMeetingState = { connected: boolean; shared: boolean; from?: string; liveLink?: string }
export type TeamOptions = { auto?: boolean; live?: boolean }
