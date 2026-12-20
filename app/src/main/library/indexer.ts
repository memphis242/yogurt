import { setImmediate as yieldThread } from 'node:timers/promises'
import type { Store } from '../store'
import type { Queue } from '../notes/queue'
import type { Library, LibraryChunk, LibraryCursor } from './store'
import type { Embedder } from './embedder'
import { chunkNotes, chunkTranscript, type ChunkKind } from './chunks'
import { VectorIndex } from './vectors'

/** chunks embedded per request: a stop, and a search waiting in the search engine, wait for one batch at most */
const BATCH = 4
/** after a job fails, it is tried again after this long, twice as long each time it fails again, up to RETRY_MAX_MS */
const RETRY_MS = 30_000
const RETRY_MAX_MS = 30 * 60_000
/** meetings listed at a time in a pass over the whole library */
const PAGE = 100
/**
 * Work done in one go before the thread is given back (every key press and click goes through it). One meeting is
 * always looked at in one go, so a long meeting whose lines changed can take a little longer than this.
 */
const SLICE_MS = 10

/**
 * Keeps the library in step with the meetings, as an `index` job in the model queue (last in line, never while a
 * meeting records): finished meetings that are new or changed are chunked again (plain code, instant), then chunks
 * without a vector are embedded, newest meetings first. The vectors for search are kept in memory and follow what changed.
 *
 * A meeting that changed costs that meeting: it is looked at on its own (changed), and so are the meetings whose lines
 * changed without a word to the indexer (the store marks them). The whole library is gone over at launch, after an
 * import and when the embedding model lands (schedule), a few meetings at a time, giving the thread back in between.
 * One job at most waits or runs: what is asked for meanwhile joins it.
 */
export function createIndexer(o: { store: Pick<Store, 'meeting' | 'segments' | 'notes'>; library: Library; embedder: Embedder; queue: Pick<Queue, 'enqueue'>
  /** how the thread is given back between slices (tests count them) */
  pause?: () => Promise<unknown> }) {
  const index = new VectorIndex()
  /** meetings whose vectors changed since the index was read: read again on the next search */
  const dirty = new Set<string>()
  let loaded = false
  /** meetings that changed since the last job looked: each is looked at on its own */
  const changed = new Set<string>()
  /** the whole library is due a look */
  let everything = false
  /** meetings chunked here whose chunks wait for their vectors */
  const unread = new Set<string>()
  /** the one job waiting or running in the queue */
  let job: Promise<void> | undefined
  const pause = o.pause ?? (() => yieldThread())

  /** between two meetings: the thread is given back once a slice is used up */
  const slices = () => {
    let until = performance.now() + SLICE_MS
    return async () => { if (performance.now() >= until) { await pause(); until = performance.now() + SLICE_MS } }
  }

  /** a meeting's chunks made now (also from search, for a meeting not reached yet) */
  const chunk = (meetingId: string, signature: string, lines?: string) => {
    const m = o.store.meeting(meetingId)
    if (!m) return
    const transcript = chunkTranscript(o.store.segments(meetingId))
    const notes = o.store.notes(meetingId)
    // the person's notes and the summary are searched by meaning too
    const chunks = [...transcript, ...chunkNotes(notes.mine, 'mine'), ...chunkNotes(notes.enhanced ?? '', 'summary')]
    const spoke = chunks.flatMap((c) => c.speakers).filter((s) => s !== 'You' && s !== 'Them')
    const people = [...new Set([...m.attendees.map((a) => a.name.trim()).filter(Boolean), ...spoke])]
    o.library.setChunks(meetingId, signature, people, chunks, lines)
    dirty.add(meetingId)
    unread.add(meetingId)
  }
  /** one finished meeting brought in step; nothing of any other meeting is read */
  const check = (meetingId: string) => { const s = o.library.stale(meetingId); if (s) chunk(meetingId, s.signature, s.lines) }

  /** the meetings of the whole library, a page at a time; false: stopped part way */
  const everyMeeting = async (signal: AbortSignal, rest: () => Promise<void>, each: (page: ReturnType<Library['page']>) => Promise<boolean>) => {
    let after: LibraryCursor | undefined
    for (;;) {
      const page = o.library.page(PAGE, after)
      if (!(await each(page))) return false
      if (page.length < PAGE) return true
      after = page[page.length - 1]
      await rest()
      if (signal.aborted) return false
    }
  }

  /**
   * Vectors for these meetings' unread chunks, a batch at a time (a batch can hold several short meetings). How many
   * chunks were read; undefined: stopped, or the model is not there.
   */
  const embed = async (meetingIds: string[], signal: AbortSignal, rest: () => Promise<void>) => {
    const model = o.embedder.model()
    let batch: Array<LibraryChunk & { title: string }> = [], read = 0
    /** meetings whose unread chunks are all in a batch by now */
    const whole: string[] = []
    const send = async () => {
      const todo = batch
      batch = []
      if (todo.length) {
        const vectors = await o.embedder.docs(todo)
        if (!vectors) return false
        // chunks made again meanwhile (a changed meeting) are gone: their rows no longer exist, so nothing is written
        todo.forEach((c, i) => { o.library.setVector(c.id, model, vectors[i]); dirty.add(c.meetingId) })
        read += todo.length
      }
      for (const id of whole.splice(0)) if (o.library.setEmbedded(id, model)) unread.delete(id)
      return !signal.aborted
    }
    for (const id of meetingIds) {
      for (const c of o.library.unembedded(id, model)) {
        batch.push(c)
        if (batch.length >= BATCH && !(await send())) return undefined
      }
      whole.push(id)
      await rest()
      if (signal.aborted) return undefined
    }
    return (await send()) ? read : undefined
  }

  /**
   * The job: the meetings that changed, the whole library when it is due, then vectors for what was chunked. It goes
   * round again for what was asked meanwhile; stopped by the queue (other work, a recording), it starts over later
   * with what it did kept, so little is left to do.
   */
  const run = async (signal: AbortSignal) => {
    const rest = slices()
    for (;;) {
      for (const id of changed) {
        changed.delete(id)
        check(id)
        await rest()
        if (signal.aborted) return
      }
      const full = everything
      everything = false
      try {
        if (full) {
          const done = await everyMeeting(signal, rest, async (page) => {
            for (const m of page) {
              if (m.finished) check(m.id)
              await rest()
              if (signal.aborted) return false
            }
            return true
          })
          if (!done) { everything = true; return }
        } else {
          // lines that changed with no word to the indexer (names from the call, echoes hidden, another app): the store knows which meetings
          const seen = new Set<string>()
          for (;;) {
            const ids = o.library.uncounted(PAGE).filter((id) => !seen.has(id))
            if (!ids.length) break
            for (const id of ids) {
              seen.add(id)
              check(id)
              await rest()
              if (signal.aborted) return
            }
          }
        }
        if (o.embedder.ready()) {
          const model = o.embedder.model()
          if (full) {
            const done = await everyMeeting(signal, rest, async (page) => (await embed(page.filter((m) => m.indexed && m.embedded !== model).map((m) => m.id), signal, rest)) !== undefined)
            // stopped by the queue: the pass is still due. The model gone meanwhile: it is asked for again when one lands
            if (!done) { if (signal.aborted) everything = true; return }
          }
          // what was chunked here and not read yet; again for chunks made meanwhile (a search reaching a changed meeting)
          while (unread.size) {
            const read = await embed([...unread], signal, rest)
            if (read === undefined) return
            // nothing left to read: what is still listed is in the Trash or gone (a restore lists it again)
            if (!read) { unread.clear(); break }
          }
        }
      } catch (e) {
        if (full) everything = true
        throw e
      }
      if (!changed.size && !everything) return
    }
  }

  /** why the last job failed, until one works; and when it is tried again */
  let failed: string | undefined
  let retryMs = RETRY_MS
  let retry: ReturnType<typeof setTimeout> | undefined
  /** the job put in the queue, unless it waits or runs there already; resolves when nothing asked for is left to do */
  const start = (): Promise<void> => job ??= o.queue.enqueue(run, 'index').then(() => true, (e) => {
    failed = e instanceof Error ? e.message : String(e)
    console.error(`indexing meetings failed; trying again in ${Math.round(retryMs / 1000)} s`, e)
    // what it had left is still to do (unread chunks, a pass due): the same job, later
    clearTimeout(retry)
    retry = setTimeout(() => { retry = undefined; void start() }, retryMs)
    retry.unref?.()
    retryMs = Math.min(retryMs * 2, RETRY_MAX_MS)
    return false
  }).then((ok) => {
    job = undefined
    if (ok) { failed = undefined; retryMs = RETRY_MS }
    // asked for in the moment between the job's last look and its end
    if (ok && (changed.size || everything)) return start()
  })

  return {
    /** why the last index job failed, until one works (it is tried again by itself) */
    failure: () => failed,
    /** one pass over the whole library, outside the queue */
    pass: (signal: AbortSignal) => { everything = true; return run(signal) },
    /** the whole library gone over, through the queue; resolves when it is done */
    schedule: () => { everything = true; return start() },
    /** this meeting changed (its notes were written, its lines, title or people changed): it alone is looked at, through the queue */
    changed: (meetingId: string) => { changed.add(meetingId); return start() },
    /**
     * Chunks for these meetings now if theirs are missing or out of date (search reaching a meeting the job has not).
     * Each meeting is read on its own, and the thread is given back in between when there are many.
     */
    async ensure(meetingIds: string[]) {
      const rest = slices()
      for (const id of meetingIds) {
        if (o.library.unfinished(id)) chunk(id, 'live')
        else check(id)
        await rest()
      }
    },
    /** the vectors for search, up to date with what was embedded */
    vectors(): VectorIndex {
      const model = o.embedder.model()
      if (!loaded) {
        loaded = true; dirty.clear()
        const by = new Map<string, Array<{ id: number; vector: Float32Array; kind: ChunkKind }>>()
        for (const v of o.library.vectors(model)) { const l = by.get(v.meetingId) ?? []; l.push(v); by.set(v.meetingId, l) }
        for (const [id, rows] of by) index.set(id, rows)
      } else if (dirty.size) {
        const ids = [...dirty]
        dirty.clear()
        const by = new Map<string, Array<{ id: number; vector: Float32Array; kind: ChunkKind }>>(ids.map((id) => [id, []]))
        for (const v of o.library.vectors(model, ids)) by.get(v.meetingId)?.push(v)
        for (const [id, rows] of by) index.set(id, rows)
      }
      return index
    },
    /** the meeting was deleted, or moved to the Trash */
    forget(meetingId: string) { index.drop(meetingId); dirty.delete(meetingId); changed.delete(meetingId); unread.delete(meetingId) },
    /** the meeting came back from the Trash: its vectors are read again on the next search, and it is looked at like one that changed */
    restored(meetingId: string) { dirty.add(meetingId); unread.add(meetingId); changed.add(meetingId); void start() },
    /** meetings came in from a backup: read every vector again, and index what is new */
    refresh() { loaded = false; index.clear(); return this.schedule() },
  }
}
export type Indexer = ReturnType<typeof createIndexer>
