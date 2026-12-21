// What the team server and Yogurt say to each other. Both sides check what they are sent with these: the server
// never trusts an app, and an app never trusts the server.

/** One line of a transcript. mine: said into the microphone of the person who shared the meeting */
export type TeamLine = { startMs: number; endMs: number; speaker: string | null; mine: boolean; text: string }
/** A shared meeting: its notes, summary and transcript, and the shared folders it is filed in (none: unfiled) */
export type TeamMeeting = { title: string; startedAt: number; endedAt: number | null; durationMs: number | null; people: string[]
  folderIds: string[]; notes: string; summary: string | null; transcript: TeamLine[] }
/** A folder the team shares. parentId: the folder it is inside, null at the top */
export type TeamFolder = { name: string; parentId: string | null; icon: string; color: string }
export type TeamChange =
  | { seq: number; kind: 'meeting'; id: string; owner: string; deleted?: true; record?: TeamMeeting }
  | { seq: number; kind: 'folder'; id: string; owner: string; record: TeamFolder }
export type TeamChanges = { changes: TeamChange[]; cursor: number; more: boolean; epoch: string }
/** A line of a transcript being written. key names it, so the same key sent again replaces the line */
export type LiveLine = { key: string; startMs: number; speaker: string | null; mine: boolean; text: string }
/** partial: the words being said right now, not yet a line (null: none). ended: the recording stopped. notes and
 * summary: the owner's notes and the written summary as they stand (summary null until written); left out, unchanged */
export type LivePost = { title: string; viewKey: string; lines?: LiveLine[]; partial?: { mine: boolean; text: string } | null; ended?: true; notes?: string; summary?: string | null }
export type LiveSession = { id: string; title: string; owner: string; startedAt: number; ended: boolean }

export const ID = /^[\w-]{1,64}$/
export const KEY = /^[\w-]{43}$/
const str = (x: unknown, max: number): x is string => typeof x === 'string' && x.length <= max
const time = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0
const obj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)

export function asFolder(x: unknown): TeamFolder | undefined {
  if (!obj(x) || !str(x.name, 200) || !x.name.trim() || !str(x.icon, 40) || !str(x.color, 40)) return undefined
  if (x.parentId !== null && !(typeof x.parentId === 'string' && ID.test(x.parentId))) return undefined
  return { name: x.name, parentId: x.parentId as string | null, icon: x.icon, color: x.color }
}

export function asMeeting(x: unknown): TeamMeeting | undefined {
  if (!obj(x) || !str(x.title, 500) || !time(x.startedAt) || !str(x.notes, 2_000_000)) return undefined
  if (x.endedAt !== null && !time(x.endedAt) || x.durationMs !== null && !time(x.durationMs)) return undefined
  if (x.summary !== null && !str(x.summary, 2_000_000)) return undefined
  if (!Array.isArray(x.people) || x.people.length > 500 || !x.people.every((p) => str(p, 200))) return undefined
  if (!Array.isArray(x.folderIds) || x.folderIds.length > 100 || !x.folderIds.every((f) => typeof f === 'string' && ID.test(f))) return undefined
  if (!Array.isArray(x.transcript) || x.transcript.length > 100_000) return undefined
  const transcript: TeamLine[] = []
  for (const l of x.transcript as unknown[]) {
    if (!obj(l) || !time(l.startMs) || !time(l.endMs) || !str(l.text, 20_000) || typeof l.mine !== 'boolean' || l.speaker !== null && !str(l.speaker, 200)) return undefined
    transcript.push({ startMs: l.startMs, endMs: l.endMs, speaker: l.speaker as string | null, mine: l.mine, text: l.text })
  }
  return { title: x.title, startedAt: x.startedAt, endedAt: x.endedAt as number | null, durationMs: x.durationMs as number | null,
    people: x.people as string[], folderIds: x.folderIds as string[], notes: x.notes, summary: x.summary as string | null, transcript }
}

export function asLivePost(x: unknown): LivePost | undefined {
  if (!obj(x) || !str(x.title, 500) || typeof x.viewKey !== 'string' || !KEY.test(x.viewKey)) return undefined
  const lines: LiveLine[] = []
  if (x.lines !== undefined) {
    if (!Array.isArray(x.lines) || x.lines.length > 2000) return undefined
    for (const l of x.lines as unknown[]) {
      if (!obj(l) || !str(l.key, 80) || !l.key || !time(l.startMs) || !str(l.text, 20_000) || typeof l.mine !== 'boolean' || l.speaker !== null && !str(l.speaker, 200)) return undefined
      lines.push({ key: l.key, startMs: l.startMs, speaker: l.speaker as string | null, mine: l.mine, text: l.text })
    }
  }
  let partial: LivePost['partial']
  if (x.partial === null) partial = null
  else if (x.partial !== undefined) {
    if (!obj(x.partial) || !str(x.partial.text, 20_000) || typeof x.partial.mine !== 'boolean') return undefined
    partial = { mine: x.partial.mine, text: x.partial.text }
  }
  if (x.ended !== undefined && x.ended !== true) return undefined
  if (x.notes !== undefined && !str(x.notes, 2_000_000)) return undefined
  if (x.summary !== undefined && x.summary !== null && !str(x.summary, 2_000_000)) return undefined
  return { title: x.title, viewKey: x.viewKey, ...(lines.length ? { lines } : {}), ...(partial !== undefined ? { partial } : {}), ...(x.ended ? { ended: true as const } : {}),
    ...(x.notes !== undefined ? { notes: x.notes } : {}), ...(x.summary !== undefined ? { summary: x.summary as string | null } : {}) }
}

export function asChanges(x: unknown): TeamChanges | undefined {
  if (!obj(x) || !Array.isArray(x.changes) || x.changes.length > 1000 || !time(x.cursor) || typeof x.more !== 'boolean' || !str(x.epoch, 80)) return undefined
  const changes: TeamChange[] = []
  for (const c of x.changes as unknown[]) {
    if (!obj(c) || !time(c.seq) || typeof c.id !== 'string' || !ID.test(c.id) || !str(c.owner, 200)) return undefined
    if (c.kind === 'folder') {
      const record = asFolder(c.record)
      if (!record) return undefined
      changes.push({ seq: c.seq, kind: 'folder', id: c.id, owner: c.owner, record })
    } else if (c.kind === 'meeting') {
      if (c.deleted === true) { changes.push({ seq: c.seq, kind: 'meeting', id: c.id, owner: c.owner, deleted: true }); continue }
      const record = asMeeting(c.record)
      if (!record) return undefined
      changes.push({ seq: c.seq, kind: 'meeting', id: c.id, owner: c.owner, record })
    } else return undefined
  }
  return { changes, cursor: x.cursor, more: x.more, epoch: x.epoch }
}
