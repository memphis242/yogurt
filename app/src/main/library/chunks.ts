import { AUDIO_SPEAKER } from '../../shared/audioUpload'
import { micVoice } from '../../shared/micVoice'
import type { Segment } from '../store'
import { transcriptText } from '../notes/enhance'

/**
 * A meeting's transcript cut into pieces of about 300 words, for search across meetings: big enough to hold a point
 * with what led to it, small enough that the top dozen fit in one answer. Cuts fall where the speaker changes, so a
 * chunk reads like the transcript the notes model knows ("Name: …" lines).
 */
export const CHUNK_WORDS = 300

/** what a chunk is from: the transcript, the person's own notes, or the summary */
export type ChunkKind = 'transcript' | 'mine' | 'summary'
export type Chunk = { startMs: number; endMs: number; text: string; speakers: string[]; /** transcript when left out */ kind?: ChunkKind }

const who = (s: Segment) => (s.speaker === AUDIO_SPEAKER ? 'Audio' : s.track === 'me' ? micVoice(s) ?? 'You' : s.speaker || 'Them')
const count = (s: string) => s.split(/\s+/).filter(Boolean).length

/** segments: the meeting's visible lines, in order (hidden echo lines are left out by the store) */
export function chunkTranscript(segments: Segment[]): Chunk[] {
  // turns, and a turn too long for one chunk as runs of its lines
  const units: Segment[][] = []
  for (const s of segments) {
    const last = units.at(-1)
    const words = last ? last.reduce((n, x) => n + count(x.text), 0) : 0
    if (last && who(last[0]) === who(s) && words + count(s.text) <= CHUNK_WORDS) last.push(s); else units.push([s])
  }
  const chunks: Segment[][] = []
  let size = 0
  for (const u of units) {
    const n = u.reduce((k, x) => k + count(x.text), 0)
    const last = chunks.at(-1)
    if (last && size + n <= CHUNK_WORDS) { last.push(...u); size += n } else { chunks.push([...u]); size = n }
  }
  return chunks.map((c) => ({
    startMs: c[0].startMs, endMs: Math.max(...c.map((s) => s.endMs)), text: transcriptText(c), speakers: [...new Set(c.filter(s => s.speaker !== AUDIO_SPEAKER).map(who))],
  }))
}

/** how a notes chunk starts, so a piece of them reads as what it is wherever it turns up (an answer's source, a search hit) */
export const NOTES_LABEL: Record<Exclude<ChunkKind, 'transcript'>, string> = { mine: 'Your notes:', summary: 'Summary:' }

/**
 * A meeting's own notes or its summary (Markdown) cut into pieces of at most CHUNK_WORDS words for search across
 * meetings: whole paragraphs and bullets together, a "## " heading kept with what follows it, a paragraph longer
 * than a chunk cut between sentences. Notes have no place in the recording: startMs and endMs are 0.
 */
export function chunkNotes(markdown: string, kind: Exclude<ChunkKind, 'transcript'>): Chunk[] {
  const text = markdown.replace(/<\/?mine>/g, '').replace(/\r\n?/g, '\n').trim()
  if (!text) return []
  // blocks: a heading with the lines under it up to the next heading or blank line
  const blocks = text.split(/\n(?=#{1,6}\s)|\n\s*\n/).map((b) => b.trim()).filter(Boolean)
  const pieces = blocks.flatMap((b) => {
    if (count(b) <= CHUNK_WORDS) return [b]
    const out: string[] = []
    let cur = ''
    for (const sentence of b.split(/(?<=[.!?。！？])\s+|\n/)) {
      if (cur && count(cur) + count(sentence) > CHUNK_WORDS) { out.push(cur); cur = '' }
      cur = cur ? `${cur} ${sentence}` : sentence
      // a single run with no sentence end, longer than a chunk: cut by words
      while (count(cur) > CHUNK_WORDS) { const words = cur.split(/\s+/); out.push(words.slice(0, CHUNK_WORDS).join(' ')); cur = words.slice(CHUNK_WORDS).join(' ') }
    }
    if (cur) out.push(cur)
    return out
  })
  const chunks: string[] = []
  let size = 0
  for (const p of pieces) {
    const n = count(p)
    if (chunks.length && size + n <= CHUNK_WORDS) { chunks[chunks.length - 1] += `\n${p}`; size += n } else { chunks.push(p); size = n }
  }
  return chunks.map((c) => ({ startMs: 0, endMs: 0, text: `${NOTES_LABEL[kind]}\n${c}`, speakers: [], kind }))
}
