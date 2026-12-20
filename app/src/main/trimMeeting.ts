import { existsSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isId } from './ipcArgs'
import type { Store } from './store'
import { silenceOggOpus, silenceWav } from './audioTrim'
import type { TrimResult } from '../shared/types'

type Deps = {
  store: Pick<Store, 'meeting' | 'removeSegments' | 'updateMeeting'>
  dirOf: (id: string) => string
  /** it records, or its recording is being saved or resumed */
  busy: (id: string) => boolean
  /** resolves when its recording, transcript and voices are final */
  settle: (id: string) => Promise<void>
  /** after: its search pieces made again (what went is gone from them before this resolves), the database scrubbed, the windows told */
  changed: (id: string) => void | Promise<void>
}

/** a recording that is not joined yet (parts of a paused or interrupted one): its words may not be in the transcript */
const UNJOINED = /^part\.\d+\.json$|^(me|them)\.\d+\.(m4a|ogg|wav)$/
/** the finished tracks, the echo-cancelled mic copy among them */
const TRACK = /^(me|them)(-clean)?\.(m4a|ogg|wav)$/
/** what is worked out from the audio and kept beside it: telling voices apart (voices/precompute.ts) */
const DERIVED = /^(me|them)(\.joined|-clean)?\.f32$|^voices\.cache$/

async function settled(id: string, d: Deps): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([d.settle(id), new Promise<never>((_r, reject) => { timer = setTimeout(() => reject(new Error('the recording is still being written')), 30_000) })])
  } finally { clearTimeout(timer) }
}
const filesIn = (dir: string): string[] => {
  try { return readdirSync(dir) } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []; throw e }
}

/**
 * Remove a part of a meeting: its lines that overlap [fromMs, toMs) go, and the same stretch of every track is made
 * silent, so what was said there is gone from the transcript, the search and the recording while every other moment
 * keeps its time. The notes and summary are the person's to change (the summary can be written again).
 * Refused, with nothing changed: while it records ('recording'); a recording not joined yet ('failed'); one whose
 * audio is AAC (a Mac recording, 'audio-format': Yogurt can't make it silent without the Mac's encoder).
 */
export async function trimMeeting(id: unknown, fromMs: unknown, toMs: unknown, d: Deps): Promise<TrimResult> {
  if (!isId(id) || typeof fromMs !== 'number' || typeof toMs !== 'number' || !Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs < 0 || toMs <= fromMs) return { result: 'missing' }
  const m = d.store.meeting(id)
  if (!m) return { result: 'missing' }
  if (m.state === 'recording' || d.busy(id)) return { result: 'recording' }
  try {
    await settled(id, d)
    if (d.store.meeting(id)?.state === 'recording' || d.busy(id)) return { result: 'recording' }
    const dir = d.dirOf(id)
    const files = filesIn(dir)
    if (files.some((f) => UNJOINED.test(f))) return { result: 'failed' }
    const tracks = files.filter((f) => TRACK.test(f))
    if (tracks.some((f) => f.endsWith('.m4a'))) return { result: 'audio-format' }
    // every track worked out before any is written: a file that can't be read leaves them all as they were
    const silenced = tracks.flatMap((f) => {
      const bytes = readFileSync(join(dir, f))
      const r = f.endsWith('.ogg') ? silenceOggOpus(bytes, fromMs, toMs) : silenceWav(bytes, fromMs, toMs)
      return r ? [{ f, bytes: r.bytes }] : []
    })
    for (const { f, bytes } of silenced) {
      const tmp = join(dir, `${f}.trim.tmp`)
      writeFileSync(tmp, bytes)
      renameSync(tmp, join(dir, f))
    }
    // the exact inputs a native join keeps, and what was worked out from the audio, would still hold the stretch
    if (silenced.length) {
      rmSync(join(dir, 'original'), { recursive: true, force: true })
      for (const f of files) if (DERIVED.test(f)) unlinkSync(join(dir, f))
    }
    const lines = d.store.removeSegments(id, { fromMs, toMs })
    try { await d.changed(id) } catch (e) { console.warn('part removed; refreshing after it failed', id, e) }
    return { result: 'trimmed', lines, tracks: silenced.length }
  } catch (e) {
    console.error('removing a part of the meeting failed', id, e)
    return { result: 'failed' }
  }
}

/**
 * Only keep the notes: the recording and the whole transcript go, the person's notes and the summary stay. Unlike
 * Delete audio it doesn't wait for a transcript, since the transcript goes too, and nothing is transcribed later.
 */
export async function keepOnlyNotes(id: unknown, d: Deps): Promise<TrimResult> {
  if (!isId(id)) return { result: 'missing' }
  const m = d.store.meeting(id)
  if (!m) return { result: 'missing' }
  if (m.state === 'recording' || d.busy(id)) return { result: 'recording' }
  try {
    await settled(id, d)
    if (d.store.meeting(id)?.state === 'recording' || d.busy(id)) return { result: 'recording' }
    const dir = d.dirOf(id)
    const files = filesIn(dir)
    rmSync(join(dir, 'original'), { recursive: true, force: true })
    let tracks = 0
    for (const f of files) {
      if (TRACK.test(f)) tracks++
      if (TRACK.test(f) || UNJOINED.test(f) || DERIVED.test(f) || /\.(tmp|part|joined)$/.test(f)) unlinkSync(join(dir, f))
    }
    if (existsSync(dir) && !filesIn(dir).length) rmSync(dir, { recursive: true, force: true })
    const lines = d.store.removeSegments(id)
    // nothing left to transcribe
    d.store.updateMeeting(id, { transcriptionPending: false, transcriptionDeferred: false })
    try { await d.changed(id) } catch (e) { console.warn('notes kept; refreshing after it failed', id, e) }
    return { result: 'trimmed', lines, tracks }
  } catch (e) {
    console.error('keeping only the notes failed', id, e)
    return { result: 'failed' }
  }
}
