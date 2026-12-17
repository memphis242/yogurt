import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const handlers = vi.hoisted(() => new Map<string, (...args: any[]) => any>())
vi.mock('electron', () => ({ app: { getPreferredSystemLanguages: () => ['en-US'] }, ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn) }, BrowserWindow: {}, nativeTheme: {} }))
import { hookPreferences } from '../src/main/preferences'
import { loadSettings, summaryInstructionsSetting, updateSettings } from '../src/main/settings'
import { cleanSummaryInstructions, SUMMARY_INSTRUCTIONS_MAX } from '../src/shared/summaryInstructions'
import { enhance, enhancePrompt, FOLLOW_UP_HEAD, transcriptHead, type Llm } from '../src/main/notes/enhance'
import type { Segment } from '../src/main/store'

const dirs: string[] = []
afterEach(() => { dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })); handlers.clear() })

describe('the setting', () => {
  it('is cleaned: trimmed, line breaks kept, cut at the limit; anything not text is refused', () => {
    expect(cleanSummaryInstructions('  Focus on risks.\r\n- Short  \n')).toBe('Focus on risks.\n- Short')
    expect(cleanSummaryInstructions('x'.repeat(SUMMARY_INSTRUCTIONS_MAX + 50))).toHaveLength(SUMMARY_INSTRUCTIONS_MAX)
    expect(cleanSummaryInstructions('   ')).toBe('')
    for (const v of [null, undefined, 1, {}, [], true]) expect(cleanSummaryInstructions(v)).toBeUndefined()
  })

  it('is saved over IPC, read back by settings:get, cleared by blank, and leaves other preferences alone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yogurt-summary-instructions-')); dirs.push(dir)
    const file = join(dir, 'settings.json')
    hookPreferences({ setShowNextMeeting: vi.fn(), file, permissions: {} as Parameters<typeof hookPreferences>[0]['permissions'], ask: false, setLogin() {}, loginOn: () => false, macName: () => '', relaunch: () => false, setTrayVisible() {}, setDockVisible() {} })
    const get = () => handlers.get('settings:get')!()
    const set = (value: unknown) => handlers.get('settings:summary-instructions')!(null, value)
    expect(get().summaryInstructions).toBe('')
    updateSettings(file, { theme: 'dark' })
    expect(set('  Lead with decisions.\n\nThen risks.  ')).toBe('Lead with decisions.\n\nThen risks.')
    expect(get().summaryInstructions).toBe('Lead with decisions.\n\nThen risks.')
    for (const value of [null, 3, {}, []]) expect(set(value)).toBeUndefined()
    expect(summaryInstructionsSetting(loadSettings(file))).toBe('Lead with decisions.\n\nThen risks.')
    expect(set('  ')).toBe('')
    expect(loadSettings(file)).toEqual({ theme: 'dark' })
    // a hand-edited settings file with something odd in it reads as none
    updateSettings(file, { summaryInstructions: 42 as unknown as string })
    expect(get().summaryInstructions).toBe('')
  })
})

describe('the notes prompt', () => {
  const base = { title: 'Launch sync', attendees: [{ name: 'Maya Chen', email: null }], mine: '', transcript: 'You: Hi.\nMaya Chen: Hello.', language: 'English' }

  it('is unchanged byte for byte without instructions', () => {
    expect(enhancePrompt({ ...base, instructions: '' })).toBe(enhancePrompt(base))
    expect(enhancePrompt({ ...base, instructions: '  \n ' })).toBe(enhancePrompt(base))
  })

  it('adds them after the built-in rules, keeps the start read in during the meeting, and lets a rewrite note go over them', () => {
    const original = enhancePrompt(base)
    const p = enhancePrompt({ ...base, instructions: 'Lead with risks.\nNo more than 10 bullets.' })
    expect(p.startsWith(original)).toBe(true)
    expect(p.startsWith(transcriptHead)).toBe(true)
    expect(p).toContain('standing instructions')
    expect(p).toContain('never allow facts that were not said or typed')
    expect(p.endsWith(JSON.stringify('Lead with risks.\nNo more than 10 bullets.'))).toBe(true)
    const both = enhancePrompt({ ...base, instructions: 'Lead with risks.', note: 'In French' })
    expect(both.indexOf('"Lead with risks."')).toBeLessThan(both.indexOf('For this rewrite only'))
    expect(both.endsWith('"In French"')).toBe(true)
  })

  it('reaches the model through enhance()', async () => {
    const seg = (startMs: number, text: string): Segment => ({ id: startMs, meetingId: 'm', track: 'me', startMs, endMs: startMs + 1000, text, speaker: 'me' })
    const prompts: string[] = []
    const llm: Llm = {
      contextSize: 32000,
      count: async (xs) => xs.map((s) => s.split(/\s+/).length),
      chat: async (prompt) => { prompts.push(prompt); return prompt.startsWith(FOLLOW_UP_HEAD) ? 'NONE' : '## Plan\n- Ship Tuesday.\n## Risks\n- Pricing.\n## Next steps\n- **You:** send the deck' },
    }
    await enhance({ meeting: { title: 'Plan', attendees: [] }, mine: '', segments: [seg(0, 'We ship Tuesday.')], language: 'en', instructions: 'Lead with risks.' }, llm, () => {})
    expect(prompts[0]).toContain('"Lead with risks."')
  })

  it('reaches every step of a revision, before the note and the step instruction, with the note taking precedence', async () => {
    const seg: Segment = { id: 1, meetingId: 'm', track: 'me', startMs: 0, endMs: 1000, text: 'We ship Tuesday.', speaker: 'me' }
    const prompts: string[] = []
    const llm: Llm = {
      contextSize: 32000,
      count: async (xs) => xs.map((s) => s.split(/\s+/).length),
      chat: async (prompt) => { prompts.push(prompt); return prompts.length === 1 ? 'ALL' : '## Plan\n- Ship Tuesday.' },
    }
    await enhance({ meeting: { title: 'Plan', attendees: [] }, mine: '', segments: [seg], language: 'en', instructions: 'Lead with risks.', note: 'In French', current: '## Plan\n- Ship Tuesday.\n## Risks\n- Pricing.' }, llm, () => {})
    expect(prompts.length).toBeGreaterThanOrEqual(2)
    for (const p of prompts) {
      const at = (s: string) => p.indexOf(s)
      expect(at('"Lead with risks."')).toBeGreaterThan(at('Block 1:'))
      expect(at('"Lead with risks."')).toBeLessThan(at('For this rewrite only'))
      expect(at('"In French"')).toBeLessThan(at('Which blocks need changing?') >= 0 ? at('Which blocks need changing?') : at('Rewrite the entire current summary'))
    }
    expect(prompts[0]).toContain('Apply them only to the parts the request changes')
  })
})
