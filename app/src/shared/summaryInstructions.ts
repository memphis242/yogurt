/** Standing instructions for every summary, from Settings: longest kept */
export const SUMMARY_INSTRUCTIONS_MAX = 2000

/** what is saved: trimmed, line breaks kept (\r\n as \n), cut at the limit; '' is none */
export function cleanSummaryInstructions(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined
  return v.replace(/\r\n?/g, '\n').replace(/[^\S\n]+$/gm, '').trim().slice(0, SUMMARY_INSTRUCTIONS_MAX).trim()
}
