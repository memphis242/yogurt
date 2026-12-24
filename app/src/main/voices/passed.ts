import { readFileSync, renameSync, writeFileSync } from 'node:fs'

/**
 * The meetings whose voices were told apart, in a small file in the profile, each with the grouping it was done with
 * (index.ts VOICES_VERSION) and its cap: each is done again when either changes. Ids and numbers only. A plain list
 * of ids means grouping 1; a number per id means that grouping with no cap.
 */
export function passedMeetings(file: string) {
  const done = new Map<string, { version: number; maxVoices?: number }>()
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (Array.isArray(raw)) { for (const id of raw) if (typeof id === 'string') done.set(id, { version: 1 }) }
    else if (raw && typeof raw === 'object') for (const [id, v] of Object.entries(raw)) {
      if (typeof v === 'number') done.set(id, { version: v })
      else if (v && typeof v === 'object' && 'version' in v && typeof v.version === 'number') {
        const maxVoices = 'maxVoices' in v && typeof v.maxVoices === 'number' && Number.isInteger(v.maxVoices) && v.maxVoices >= 1 ? v.maxVoices : undefined
        done.set(id, { version: v.version, ...(maxVoices === undefined ? {} : { maxVoices }) })
      }
    }
  } catch { /* none told apart yet */ }
  return {
    /** the grouping a meeting was told apart with, or undefined when it never was */
    version: (id: string): number | undefined => done.get(id)?.version,
    /** the cap used by that pass, or undefined when it had none */
    maxVoices: (id: string): number | undefined => done.get(id)?.maxVoices,
    add(id: string, version: number, maxVoices?: number) {
      if (done.get(id)?.version === version && done.get(id)?.maxVoices === maxVoices) return
      done.set(id, { version, ...(maxVoices === undefined ? {} : { maxVoices }) })
      // write-then-rename, so a crash never leaves half a file
      try { writeFileSync(file + '.tmp', JSON.stringify(Object.fromEntries(done))); renameSync(file + '.tmp', file) } catch (e) { console.warn('voices: could not note that a meeting was told apart', e) }
    },
  }
}
