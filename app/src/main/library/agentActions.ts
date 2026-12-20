import type { ChatModelFunctions } from 'node-llama-cpp'
import type { AskAction, AgentMeeting } from '../../shared/askAgent'
import { language, t } from '../../shared/i18n'
import type { Folder, Store } from '../store'
import { renameMeeting, TITLE_MAX } from '../meeting'
import { editDistance } from '../vocab'
import { folderPath } from '../../shared/folderTree'

// As with date parsing, an English request can skip the usual evidence search.
// Other phrasings still reach the model with the same permissions. "Give me the title of…" asks for an answer, not a change.
const LEAD = /^(?:(?:(?:can|could|would|will) you|please|hey|let['’]s|i want (?:you )?to)[, ]+)*/i
const CHANGE = /^(?:rename|retitle|(?:give|set|change|update|improve|make)(?! me\b)\b.*\btitle\b|(?:give|set|change|update|improve)(?! me\b)\b.*\b(?:meeting|note|this|it)\b.*\bname\b|(?:set|change|update|improve) (?:the|its) name\b|(?:call|title|name) (?:it|this)\b)/i
export const titleRequest = (question: string) => CHANGE.test(question.replace(LEAD, ''))

export function moveRequest(question: string) {
  const request = question.trim().replace(/[ \t]+/g, ' ').replace(LEAD, '')
  const match = /^(?:add|put|move|file|place|save) (?:this(?: meeting| note)?|it|the (?:meeting|note)) (?:to|into|in) (.+)$/i.exec(request)
  if (!match) return
  const phrase = match[1].replace(/[.!?]+$/, '').replace(/(?:,? (?:too|please))+$/i, '').trim()
  if (/^(?:(?:a|the|another|some) )?folder$/i.test(phrase)) return
  // An article or "folder" can also be part of a name. Check every reading for collisions.
  const withoutArticle = phrase.replace(/^the /i, '')
  const folder = withoutArticle.replace(/ folder$/i, '')
  if (!folder || folder.length > 200) return
  return { folder, alternatives: [phrase, withoutArticle, phrase.replace(/ folder$/i, '')], named: / folder$/i.test(withoutArticle) || /^(?:move|file) /i.test(request) }
}

export type MoveLookup = Pick<Store, 'meeting' | 'folders' | 'foldersOf'>

function folderKey(name: string) {
  const normalized = name.normalize('NFKC').toLowerCase()
  return normalized.replaceAll('&', 'and').replace(/[\p{P}\s]/gu, '') || normalized
}

const PATH_SEP = '\u0001'
// A path may be spelled with "/", ">", "\\", an arrow or a guillemet; the key drops all of them with the spaces.
const pathKey = (text: string) => folderKey(text.replace(/[>\\→›»]/g, '/'))

// The keys a request can match a folder by: its name, its parent's name and its name, and so on up to its whole path.
function pathKeys(folders: Folder[], folder: Folder) {
  const names = folderPath(folders, folder.id, PATH_SEP).split(PATH_SEP).map(folderKey)
  return names.map((_, i) => names.slice(i).join(''))
}

// A name or a path, whole or from some parent down. A whole path out-ranks the same words as the tail of a deeper one.
function matchingFolders(folders: Folder[], names: string[]) {
  const keys = new Set(names.flatMap(name => [folderKey(name), pathKey(name)]))
  const found = folders.filter(f => pathKeys(folders, f).some(k => keys.has(k)))
  const whole = found.filter(f => keys.has(pathKeys(folders, f)[0]) && pathKeys(folders, f).length > 1)
  return whole.length ? whole : found
}

/** The name when no other folder shares it, else the whole path ("Work / Notes"). */
export function folderLabel(folders: Folder[], folder: Folder) {
  const key = folderKey(folder.name)
  return folders.some(f => f.id !== folder.id && folderKey(f.name) === key) ? folderPath(folders, folder.id) : folder.name
}

// "Add this to the notes" is not about folders. Unless the request says folder, moves or files, the name has to be an existing one or close to it.
export function asksForFolder(store: MoveLookup, request: NonNullable<ReturnType<typeof moveRequest>>) {
  if (request.named) return true
  const folders = store.folders(), key = folderKey(request.folder.split(/[/>\\→›»]/).at(-1) || request.folder)
  // a typo allowance that grows with the name: on a short one, a letter off is often just another word ("notes" and Votes)
  const allowed = (k: string) => Math.min(key.length, k.length) >= 8 ? 2 : Math.min(key.length, k.length) >= 6 ? 1 : 0
  return matchingFolders(folders, [request.folder, ...request.alternatives]).length > 0
    || folders.some(f => { const k = folderKey(f.name); const most = allowed(k); return most > 0 && editDistance(key, k, most) <= most })
}

// A reply names one folder by its name or path, or by its parent's name and its own. It is the label the choices showed.
export function folderReply(store: MoveLookup, text: string) {
  if (!text.trim() || text.length > 80 || /[\r\n?？]/.test(text)) return
  const all = store.folders(), matches = matchingFolders(all, [text])
  if (matches.length === 1) return folderLabel(all, matches[0])
}

// The meeting is in a folder when it was put there itself, not through a subfolder; filing it in a parent adds that folder to its own.
export const isFiledIn = (store: MoveLookup, meetingId: string, folderId: string) => store.foldersOf(meetingId).some(f => f.id === folderId)

// Resolve an existing, unambiguous destination both when asking and when the person agrees. name is a name or a path.
export function moveTarget(store: MoveLookup, id: string, name: string, alternatives: string[] = []) {
  const meeting = store.meeting(id)
  if (!meeting || meeting.trashedAt != null) return
  const all = store.folders()
  const matches = matchingFolders(all, [name, ...alternatives])
  if (matches.length !== 1) {
    // Distance ranks suggestions only. Even a one-letter difference needs clarification.
    const key = folderKey(name)
    const choices = matches.length ? matches : all.map(folder => ({ folder, distance: Math.min(editDistance(key, folderKey(folder.name)), editDistance(key, pathKey(folderPath(all, folder.id)))) }))
      .sort((a, b) => a.distance - b.distance).map(item => item.folder)
    const folders = new Intl.ListFormat(language(), { type: 'disjunction' }).format(choices.slice(0, 3).map(f => folderLabel(all, f)))
    const answer = !folders ? t('There are no folders yet.') : matches.length
      ? t('Several folders match. Which did you mean, {folders}?', { folders })
      : t("I couldn't find that folder. Did you mean {folders}?", { folders })
    return { answer, folderChoiceFor: id }
  }
  const folder = matches[0]
  const label = folderLabel(all, folder)
  if (isFiledIn(store, id, folder.id)) return { answer: t('This meeting is already in {folder}.', { folder: label }) }
  return { meeting, folder, label }
}

// The folder an approved move names. It must still be the one folder the card's label points to (not renamed, no lookalike made since) and not hold the meeting itself.
export function approvedMoveTarget(store: MoveLookup, id: string, folderId: string, folderName: string) {
  const meeting = store.meeting(id)
  const matches = matchingFolders(store.folders(), [folderName]), folder = matches[0]
  if (!meeting || meeting.trashedAt != null || matches.length !== 1 || folder.id !== folderId) return
  if (isFiledIn(store, id, folder.id)) return
  return { meeting, folder }
}

export type SaveAction = (action: AskAction, meeting: AgentMeeting) => void
type Action = { tool: ChatModelFunctions[string] } & (
  | { kind: 'rename'; needsApproval: false; apply(meetingId: string, args: unknown, save: SaveAction): string }
  | { kind: 'move'; needsApproval: true; propose(meetingId: string, args: unknown, save: SaveAction, store: MoveLookup, alternatives?: string[]): string | { answer: string; folderChoiceFor?: string } }
)

export const actions: Record<string, Action> = {
  rename_meeting: {
    kind: 'rename', needsApproval: false,
    tool: {
      description: 'Rename the open meeting only when the current user asks for a new title. Use their title or choose a short, specific one from the notes if asked.',
      params: { type: 'object', properties: { title: { type: 'string', minLength: 1, maxLength: TITLE_MAX } }, required: ['title'] },
    },
    apply(id, args, save) {
      if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length !== 1 || !Object.hasOwn(args, 'title')) return 'Provide only the new title.'
      const { title } = args as { title: unknown }
      if (typeof title !== 'string' || !title.trim() || title.trim().length > TITLE_MAX) return `Use a nonempty title up to ${TITLE_MAX} characters.`
      const meeting = renameMeeting(id, title, (before, title) => {
        save({ kind: 'rename', meetingId: id, before: { title: before.title, titleSource: before.titleSource }, title },
          { meetingId: id, title, startedAt: before.startedAt })
      })
      if (!meeting) return 'The title was not changed.'
      return `Renamed the open meeting to ${JSON.stringify(meeting.title)}${/[!?.]$/.test(meeting.title) ? '' : '.'}`
    },
  },
  move_meeting: {
    kind: 'move', needsApproval: true,
    tool: {
      description: 'Propose moving the open meeting to an existing folder named by the user. Pass its name, or its full path such as "Work / Acme" when several folders share the name. The person must approve it first.',
      params: { type: 'object', properties: { folder: { type: 'string', minLength: 1, maxLength: 200 } }, required: ['folder'] },
    },
    propose(id, args, save, store, alternatives) {
      if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length !== 1 || !Object.hasOwn(args, 'folder')) return 'Provide only the folder name.'
      const { folder } = args as { folder: unknown }
      if (typeof folder !== 'string' || !folder.trim() || folder.length > 200) return 'Provide a valid folder name.'
      const target = moveTarget(store, id, folder.trim(), alternatives)
      if (!target) return 'This change is unavailable. Do not claim it was made.'
      if (!target.folder) return target
      save({ kind: 'move', meetingId: id, folderId: target.folder.id, folderName: target.label },
        { meetingId: id, title: target.meeting.title, startedAt: target.meeting.startedAt })
      return 'Awaiting approval. The meeting has not been moved.'
    },
  },
}

export const actionTools = Object.fromEntries(Object.entries(actions).map(([name, a]) => [name, a.tool]))
