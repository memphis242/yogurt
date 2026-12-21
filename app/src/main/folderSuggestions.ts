import { createHash } from 'node:crypto'
import { folderSuggestionPrompt, neighboursAgree, parseFolderSuggestion, shouldSuggestFolder } from '../shared/folderSuggestion'
import { folderPath } from '../shared/folderTree'
import type { Store } from './store'
import type { Queue } from './notes/queue'
import type { NotesModel } from './notes/model'

/**
 * Suggest a folder after the summary is ready (or, when none fits, a new one); filing waits for the person's choice.
 * nearest: the filed meetings nearest a text by meaning, best first (the embedding model), to check the notes model's
 * pick against; none given, or nothing to go on, and the pick stands.
 */
export function createFolderSuggestions(o: { store: Store; queue: Queue; model: Pick<NotesModel, 'llm'>; changed: () => void
  nearest?: (text: string, skip: string) => Promise<string[]> }) {
  const { store } = o
  const queued = new Set<string>()
  // Appearance and sidebar order do not change a folder's meaning.
  // v2: answers in a code fence were read as no answer before, so meetings tried then get one more try
  // v3: folders inside folders (where a folder sits changes what it means), and new folders proposed
  const fingerprint = () => createHash('sha256').update('v3' + JSON.stringify(store.folders().map(f => [f.id, f.name, f.parentId ?? null]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))))).digest('hex')
  const eligible = (id: string, stamp: string) => {
    const m = store.meeting(id), previous = store.folderSuggestion(id)
    return !!m && shouldSuggestFolder({ hasFolders: store.folders().length > 0, filed: store.foldersOf(id).length > 0,
      trashed: m.trashedAt != null, recording: m.state === 'recording', summary: !!store.notes(id).enhanced,
      state: previous.state, attempted: previous.attempted, fingerprint: stamp })
  }
  function schedule(id: string) {
    if (queued.has(id) || !eligible(id, fingerprint())) return
    const requested = fingerprint()
    queued.add(id)
    void o.queue.enqueue(async signal => {
      const stamp = fingerprint()
      if (!eligible(id, stamp)) return
      const m = store.meeting(id)!
      const all = store.folders()
      const folders = all.map(f => ({ id: f.id, name: folderPath(all, f.id), examples: store.folderMeetingIds(f.id).slice(0, 4).map(id => store.meeting(id)!.title) }))
      const llm = await o.model.llm(signal, 'small')
      const prompt = folderSuggestionPrompt(folders, { ...m, summary: store.notes(id).enhanced! })
      // Do not quietly drop folders when an unusually large library exceeds the model's context.
      if ((await llm.count([prompt]))[0] + 128 > llm.contextSize) {
        if (!signal.aborted) store.saveFolderSuggestion(id, { folderId: null, confidence: null }, stamp)
        return
      }
      const answer = await llm.chat(prompt, () => {}, { maxTokens: 128, temperature: 0 })
      if (signal.aborted || fingerprint() !== stamp) return
      let result = parseFolderSuggestion(answer, folders)
      if (o.nearest && (result.folderId || result.proposal)) {
        const notes = store.notes(id).enhanced!
        const nearest = await o.nearest(`${m.title}\n${notes.slice(0, 1600)}`, id).catch((e: unknown) => { console.error('weighing a folder suggestion failed', id, e); return [] })
        if (signal.aborted || fingerprint() !== stamp) return
        const agree = result.folderId
          ? neighboursAgree(nearest, { folderMeetings: new Set(store.folderMeetingIds(result.folderId)) })
          : neighboursAgree(nearest, { proposal: true, folderOf: mid => store.foldersOf(mid).map(f => f.id) })
        if (agree === false) result = { folderId: null, confidence: result.confidence }
      }
      const fits = eligible(id, stamp)
      store.saveFolderSuggestion(id, fits ? result : { folderId: null, confidence: result.confidence }, stamp)
      o.changed()
    }, 'folder', id).catch(e => console.error('suggesting a folder failed', id, e)).finally(() => { queued.delete(id); if (fingerprint() !== requested) schedule(id) })
  }
  function refresh() {
    // one tried with these folders gets no new try, so it is not looked at (each look reads every folder: at launch that added up)
    const rows = store.db.prepare("SELECT m.id FROM meetings m JOIN notes n ON n.meeting_id = m.id WHERE m.trashed_at IS NULL AND m.suggestion_state IS NULL AND n.enhanced IS NOT NULL AND m.suggestion_attempt IS NOT ?").all(fingerprint())
    for (const row of rows) schedule(String(row.id))
  }
  return { schedule, refresh }
}
