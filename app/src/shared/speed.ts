/**
 * Settings → Summary options → Speed: what trades memory or completeness for a summary sooner after a call.
 * readAhead: reading the meeting into the notes model while it records (main/notes/readAhead.ts). Automatic keeps
 * Yogurt's own rule (Macs with 32 GB and up: off a Mac the notes model and transcription share the graphics card's
 * memory, which froze some computers, #37); On allows it anywhere, for a computer known to have the room.
 * voicesWait: how long a summary waits for the voices to be told apart (0: it goes first, the names land after it).
 * modelKeep: how long the notes model stays loaded with nothing to do; 'quit': until Yogurt quits.
 */
export type ReadAheadChoice = 'auto' | 'on' | 'off'
export const READ_AHEAD_CHOICES: readonly ReadAheadChoice[] = ['auto', 'on', 'off']
export const VOICES_WAITS_MS = [120_000, 30_000, 0] as const
export type VoicesWaitMs = typeof VOICES_WAITS_MS[number]
export type ModelKeep = 600_000 | 3_600_000 | 'quit'
export const MODEL_KEEPS: readonly ModelKeep[] = [600_000, 3_600_000, 'quit']

export const isReadAheadChoice = (v: unknown): v is ReadAheadChoice => READ_AHEAD_CHOICES.includes(v as ReadAheadChoice)
export const isVoicesWait = (v: unknown): v is VoicesWaitMs => (VOICES_WAITS_MS as readonly unknown[]).includes(v)
export const isModelKeep = (v: unknown): v is ModelKeep => MODEL_KEEPS.includes(v as ModelKeep)
/** the notes model's idle time in ms; Infinity: until Yogurt quits */
export const keepMs = (k: ModelKeep): number => k === 'quit' ? Infinity : k
