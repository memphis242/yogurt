import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { oggCrc, oggPages, opusSamples, silenceOggOpus, silenceWav, silentOpusPacket } from '../src/main/audioTrim'
import { oggOpus } from './fixtures/oggOpus'

/** a 20 ms SILK packet with recognisable bytes */
const voice = (i: number, size = 40) => { const p = new Uint8Array(size).fill(i & 0xff); p[0] = (9 << 3); return p }
const audioPackets = (bytes: Uint8Array) => {
  const pages = oggPages(bytes)
  const out: Uint8Array[] = []
  let cur: number[] = []
  for (const p of pages.slice(2)) { let at = 0; for (const l of p.lacing) { cur.push(...p.body.subarray(at, at + l)); at += l; if (l < 255) { out.push(Uint8Array.from(cur)); cur = [] } } }
  return out
}
const crcsOk = (bytes: Uint8Array) => oggPages(bytes).every((p) => {
  const b = bytes.slice(p.start, p.end); const want = new DataView(b.buffer).getUint32(22, true); new DataView(b.buffer).setUint32(22, 0, true); return oggCrc(b) === want
})

describe('Opus packets', () => {
  it('counts samples by the TOC byte', () => {
    expect(opusSamples(Uint8Array.of(9 << 3))).toBe(960) // SILK 20 ms
    expect(opusSamples(Uint8Array.of((11 << 3) | 1))).toBe(2 * 2880) // SILK 60 ms, two frames
    expect(opusSamples(Uint8Array.of((31 << 3) | 3, 3))).toBe(3 * 960) // CELT 20 ms, code 3, three frames
    expect(opusSamples(Uint8Array.of(28 << 3))).toBe(120) // CELT 2.5 ms
    expect(opusSamples(new Uint8Array())).toBe(0)
  })
  it('makes a silent packet as long as the one it replaces', () => {
    for (const n of [120, 240, 480, 960, 1920, 2880, 5760]) for (const stereo of [false, true]) {
      const p = silentOpusPacket(n, stereo)
      expect(opusSamples(p)).toBe(n)
      expect((p[0] >> 2) & 1).toBe(stereo ? 1 : 0)
    }
    expect(() => silentOpusPacket(100, false)).toThrow()
  })
})

describe('silencing a stretch of an Ogg Opus file', () => {
  it('swaps the packets in the stretch for silence, keeps every page valid and every time where it was', () => {
    const packets = Array.from({ length: 100 }, (_, i) => voice(i)) // 2 s, 20 ms each
    const file = oggOpus(packets, { perPage: 7, preSkip: 0 })
    const r = silenceOggOpus(file, 500, 1000)!
    expect(r.packets).toBe(25)
    expect(crcsOk(r.bytes)).toBe(true)
    const after = audioPackets(r.bytes)
    expect(after).toHaveLength(100)
    after.forEach((p, i) => {
      if (i >= 25 && i < 50) expect([...p]).toEqual([...silentOpusPacket(960, false)])
      else expect([...p]).toEqual([...packets[i]])
    })
    expect(oggPages(r.bytes).map((p) => p.granule)).toEqual(oggPages(file).map((p) => p.granule))
    expect(oggPages(r.bytes).at(-1)!.flags & 4).toBe(4)
    // the header pages are as they were
    const before = oggPages(file)
    expect(r.bytes.subarray(0, before[1].end)).toEqual(file.subarray(0, before[1].end))
  })
  it('counts time from after the pre-skip, and touches a packet that only overlaps the edge', () => {
    const file = oggOpus(Array.from({ length: 10 }, (_, i) => voice(i)), { preSkip: 0 })
    const r = silenceOggOpus(file, 30, 41)!
    expect(audioPackets(r.bytes).map((p) => p[1] === 0xff)).toEqual([false, true, true, false, false, false, false, false, false, false])
  })
  it('leaves a file alone when nothing is in the stretch, and refuses anything not Ogg Opus', () => {
    expect(silenceOggOpus(oggOpus([voice(1), voice(2)]), 5000, 6000)).toBeNull()
    expect(() => silenceOggOpus(new TextEncoder().encode('RIFF....WAVE'), 0, 10)).toThrow()
  })
  it('a packet that spanned pages is written whole again, split over pages of at most 255 lacing values', () => {
    // pages written by hand: P1 is 255 * 300 + 10 bytes, begun on one page and finished on the next
    const head = oggOpus([]).subarray(0, oggPages(oggOpus([]))[1].end)
    let seq = 2
    const raw = (flags: number, granule: bigint, lacing: number[], body: Uint8Array) => {
      const out = new Uint8Array(27 + lacing.length + body.length), v = new DataView(out.buffer)
      out.set([0x4f, 0x67, 0x67, 0x53, 0, flags]); v.setBigInt64(6, granule, true); v.setUint32(14, 7, true); v.setUint32(18, seq++, true)
      out[26] = lacing.length; out.set(lacing, 27); out.set(body, 27 + lacing.length)
      v.setUint32(22, oggCrc(out), true)
      return out
    }
    const p0 = voice(1), p1 = voice(2, 255 * 300 + 10), p2 = voice(3)
    const pages = [
      raw(0, 960n, [40], p0),
      raw(0, -1n, Array(255).fill(255), p1.subarray(0, 255 * 255)),
      raw(5, 2880n, [...Array(45).fill(255), 10, 40], Uint8Array.from([...p1.subarray(255 * 255), ...p2])),
    ]
    const file = Uint8Array.from([...head, ...pages.flatMap((x) => [...x])])
    expect(audioPackets(file).map((p) => p.length)).toEqual([40, 255 * 300 + 10, 40])
    const r = silenceOggOpus(file, 0, 10)!
    expect(crcsOk(r.bytes)).toBe(true)
    const out = oggPages(r.bytes).slice(2)
    expect(out.every((p) => p.lacing.length <= 255)).toBe(true)
    expect(out.some((p) => p.flags & 1)).toBe(true)
    expect(out.at(-1)!.granule).toBe(2880n)
    const after = audioPackets(r.bytes)
    expect(after.map((p) => p.length)).toEqual([3, 255 * 300 + 10, 40])
    expect([...after[1]]).toEqual([...p1])
  })
  const ffmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true } catch { return false } })()
  it.skipIf(!ffmpeg)('a real recording decodes to silence in the stretch and plays as before around it (libopus)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yogurt-trim-'))
    try {
      for (const [ch, frame] of [[1, 20], [2, 60]] as const) {
        const file = join(dir, `t${ch}.ogg`)
        execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6', '-ac', String(ch), '-c:a', 'libopus', '-b:a', '24k', '-frame_duration', String(frame), file])
        const r = silenceOggOpus(readFileSync(file), 2000, 4000)!
        writeFileSync(file, r.bytes)
        const pcm = execFileSync('ffmpeg', ['-loglevel', 'error', '-i', file, '-ac', '1', '-ar', '48000', '-f', 's16le', '-'], { maxBuffer: 1e8 })
        const s = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2)
        const rms = (a: number, b: number) => { let t = 0; for (let i = a * 48; i < b * 48; i++) t += s[i] ** 2; return Math.sqrt(t / ((b - a) * 48)) }
        expect(s.length / 48).toBeCloseTo(6000, -1)
        expect(rms(2000, 4000)).toBe(0)
        expect(rms(500, 1800)).toBeGreaterThan(1000)
        expect(rms(4200, 5500)).toBeGreaterThan(1000)
      }
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('silencing a stretch of a WAV file', () => {
  const wav = (samples: number[], rate = 1000) => {
    const out = new Uint8Array(44 + samples.length * 2)
    const v = new DataView(out.buffer)
    out.set(new TextEncoder().encode('RIFF')); v.setUint32(4, 36 + samples.length * 2, true); out.set(new TextEncoder().encode('WAVEfmt '), 8)
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true)
    out.set(new TextEncoder().encode('data'), 36); v.setUint32(40, samples.length * 2, true)
    samples.forEach((x, i) => v.setInt16(44 + i * 2, x, true))
    return out
  }
  it('zeroes the samples in the stretch and nothing else', () => {
    const r = silenceWav(wav(Array(10).fill(500)), 3, 6)!
    const v = new DataView(r.bytes.buffer)
    expect(Array.from({ length: 10 }, (_, i) => v.getInt16(44 + i * 2, true))).toEqual([500, 500, 500, 0, 0, 0, 500, 500, 500, 500])
    expect(silenceWav(wav([1, 2]), 50, 60)).toBeNull()
    expect(() => silenceWav(new Uint8Array(4), 0, 1)).toThrow()
  })
})

describe('times typed for Remove a part', () => {
  it('reads m:ss, h:mm:ss and plain seconds, as the transcript shows them', async () => {
    const { parseClock } = await import('../src/shared/transcript')
    expect(['0:00', '1:15', '75', '1:02:15', '10:00', ' 3:05 '].map(parseClock)).toEqual([0, 75_000, 75_000, 3_735_000, 600_000, 185_000])
    expect(['1:75', '2:60:00', 'abc', '', '1:2:3:4', '-1', '1.5'].map(parseClock)).toEqual(Array(7).fill(null))
  })
})
