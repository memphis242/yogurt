import type { LibraryChunk } from '../main/library/store'
import type { Context } from './context'
import { cleanNotes } from './format'
import { micVoice } from '../shared/micVoice'
import { AUDIO_SPEAKER } from '../shared/audioUpload'

export type Line = { text: string; start: number | null; end: number | null; speaker?: string }
export type Window = { text: string; start: number | null; end: number | null }
export const contentWords = (text: string) => text.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
/** Prefixes count once per distinct query word. */
export const matchedWords = (text: string, words: string[]) => {
  const tokens = contentWords(text)
  return words.filter(word => tokens.some(token => token.startsWith(word)))
}
export const enoughWords = (matched: number, total: number) => total > 0 && matched >= (total <= 2 ? total : Math.ceil(total / 2))
/** Transcript windows use visible source lines, never the chunk's flattened text. */
export function passageLines(ctx: Context, chunk: LibraryChunk): Line[] {
  if (chunk.kind === 'transcript') return ctx.store.db.prepare('SELECT track, speaker, text, start_ms, end_ms FROM segments WHERE meeting_id = ? AND hidden = 0 AND start_ms BETWEEN ? AND ? ORDER BY start_ms, id').all(chunk.meetingId, chunk.startMs, chunk.endMs).map(l => {
    const line = { track: String(l.track), speaker: l.speaker == null ? null : String(l.speaker) }
    const speaker = line.speaker === AUDIO_SPEAKER ? 'Audio' : line.track === 'me' ? micVoice(line) || ctx.myName || 'You' : line.speaker || 'Them'
    return { text: `${speaker}: ${l.text}`, start: Number(l.start_ms), end: Number(l.end_ms), speaker }
  })
  return cleanNotes(chunk.text).replace(/^(Summary:|Your notes:)\s*\n/, '').split('\n').filter(Boolean).map(text => ({ text, start: null, end: null }))
}
/**
 * Consecutive lines of about sixty words, each window starting halfway through the one before it: every line is in
 * a window, a remark cut by one window's edge is whole in the next, and a heading stays with what follows it.
 */
export function windowsOf(lines: Line[]): Window[] {
  const out: Window[] = []
  let start = 0
  while (start < lines.length) {
    let end = start, count = 0
    do { count += contentWords(lines[end].text).length; end++ } while (end < lines.length && count < 60 && !/^#+\s/.test(lines[end].text))
    if (/^#+\s/.test(lines[start].text) && end === start + 1 && end < lines.length) end++
    out.push({ text: lines.slice(start, end).map(l => l.text).join('\n'), start: lines[start].start, end: lines[end - 1].end })
    if (end >= lines.length) break
    start += Math.max(1, Math.floor((end - start) / 2))
  }
  return out
}
/** Coverage weights word ranks so sparse matches do not dominate questions. */
export function rankPassages(words: Array<{ id: number; coverage: number }>, meaning: Array<{ id: number; similarity: number }>) {
  const scores = new Map<number, { id: number; score: number; word: boolean }>()
  words.forEach((w, i) => scores.set(w.id, { id: w.id, score: w.coverage / (61 + i), word: true }))
  meaning.forEach((m, i) => { const row = scores.get(m.id) ?? { id: m.id, score: 0, word: false }; row.score += 1 / (61 + i); scores.set(m.id, row) })
  return [...scores.values()].sort((a, b) => b.score - a.score || Number(b.word) - Number(a.word))
}

/** The floor rejects unrelated windows; the margin keeps only close alternatives. */
export function meaningRanking(scores: Map<number, { similarity: number }>, floor: number, margin: number) {
  const best = Math.max(...[...scores.values()].map(s => s.similarity))
  return [...scores].filter(([, s]) => s.similarity >= floor && s.similarity >= best - margin)
    .map(([id, s]) => ({ id, similarity: s.similarity })).sort((a, b) => b.similarity - a.similarity)
}
