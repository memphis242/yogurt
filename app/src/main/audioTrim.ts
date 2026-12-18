/**
 * Silencing a stretch of a recording in place, without decoding it: what "Remove a part" does to the audio, so the words
 * said there are gone from the files and every other moment keeps its time (the transcript's times stay right).
 *
 * Ogg Opus (Windows and Linux recordings): each Opus packet in the stretch is swapped for a packet of the same length
 * that decodes to silence, and the pages are written again (lacing, sequence numbers, CRC); granule positions don't
 * change. WAV (the echo-cancelled mic copy, fake recordings): the samples are zeroed. AAC in m4a (Mac recordings) is
 * not handled here: the caller refuses rather than leave the audio as it was.
 */

const OGG_CRC = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let r = i << 24
    for (let j = 0; j < 8; j++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1
    t[i] = r >>> 0
  }
  return t
})()
export function oggCrc(b: Uint8Array): number {
  let crc = 0
  for (let i = 0; i < b.length; i++) crc = ((crc << 8) ^ OGG_CRC[((crc >>> 24) & 0xff) ^ b[i]]) >>> 0
  return crc >>> 0
}

type Page = { flags: number; granule: bigint; serial: number; seq: number; lacing: number[]; body: Uint8Array; start: number; end: number }

/** The pages of an Ogg stream (one logical stream); throws on anything that isn't one */
export function oggPages(buf: Uint8Array): Page[] {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const pages: Page[] = []
  let at = 0
  while (at < buf.length) {
    if (at + 27 > buf.length || buf[at] !== 0x4f || buf[at + 1] !== 0x67 || buf[at + 2] !== 0x67 || buf[at + 3] !== 0x53) throw new Error(`not an Ogg page at byte ${at}`)
    if (buf[at + 4] !== 0) throw new Error('unknown Ogg version')
    const n = buf[at + 26]
    if (at + 27 + n > buf.length) throw new Error('Ogg page header cut short')
    const lacing = Array.from(buf.subarray(at + 27, at + 27 + n))
    const size = lacing.reduce((a, b) => a + b, 0)
    const bodyAt = at + 27 + n
    if (bodyAt + size > buf.length) throw new Error('Ogg page cut short')
    pages.push({ flags: buf[at + 5], granule: view.getBigInt64(at + 6, true), serial: view.getUint32(at + 14, true), seq: view.getUint32(at + 18, true),
      lacing, body: buf.subarray(bodyAt, bodyAt + size), start: at, end: bodyAt + size })
    at = bodyAt + size
  }
  return pages
}

/** a page's bytes, its CRC filled in */
function pageBytes(p: { flags: number; granule: bigint; serial: number; seq: number; lacing: number[]; body: Uint8Array }): Uint8Array {
  const out = new Uint8Array(27 + p.lacing.length + p.body.length)
  const view = new DataView(out.buffer)
  out.set([0x4f, 0x67, 0x67, 0x53, 0, p.flags])
  view.setBigInt64(6, p.granule, true)
  view.setUint32(14, p.serial, true)
  view.setUint32(18, p.seq, true)
  out[26] = p.lacing.length
  out.set(p.lacing, 27)
  out.set(p.body, 27 + p.lacing.length)
  view.setUint32(22, oggCrc(out), true)
  return out
}

/** samples at 48 kHz in one Opus packet (RFC 6716 section 3.1); 0 for an empty or malformed one */
export function opusSamples(packet: Uint8Array): number {
  if (!packet.length) return 0
  const toc = packet[0], config = toc >> 3
  const frame = config < 12 ? [480, 960, 1920, 2880][config & 3] : config < 16 ? [480, 960][config & 1] : [120, 240, 480, 960][config & 3]
  const code = toc & 3
  const frames = code === 0 ? 1 : code !== 3 ? 2 : packet.length > 1 ? packet[1] & 0x3f : 0
  return frame * frames
}

/**
 * An Opus packet that decodes to `samples` of silence: CELT fullband frames whose first coded symbol is the silence
 * flag (the bytes FF FE, the silence frame libwebrtc sends). One frame, or code 3 with up to 48 equal frames.
 */
export function silentOpusPacket(samples: number, stereo: boolean): Uint8Array {
  const sizes = [960, 480, 240, 120]
  const frame = sizes.find((f) => samples % f === 0 && samples / f <= 48)
  if (!frame || samples <= 0) throw new Error(`no silent Opus packet for ${samples} samples`)
  const config = 28 + [120, 240, 480, 960].indexOf(frame)
  const n = samples / frame
  const toc = (config << 3) | (stereo ? 4 : 0)
  if (n === 1) return Uint8Array.of(toc, 0xff, 0xfe)
  const out = new Uint8Array(2 + 2 * n)
  out[0] = toc | 3
  out[1] = n
  for (let i = 0; i < n; i++) out.set([0xff, 0xfe], 2 + 2 * i)
  return out
}

const lacingOf = (size: number) => [...Array<number>(Math.floor(size / 255)).fill(255), size % 255]

/**
 * The Ogg Opus file with [fromMs, toMs) silenced: every packet that overlaps the stretch. null when none does (the
 * file is left as it is). Times count from the first sample after the pre-skip, as the player plays them.
 */
export function silenceOggOpus(buf: Uint8Array, fromMs: number, toMs: number): { bytes: Uint8Array; packets: number } | null {
  const pages = oggPages(buf)
  // packets, each with the page it ends on
  const packets: Array<{ data: Uint8Array; page: number }> = []
  let partial: Uint8Array[] = []
  pages.forEach((p, i) => {
    let at = 0, piece = 0
    for (const l of p.lacing) {
      piece += l
      if (l < 255) {
        partial.push(p.body.subarray(at, at + piece))
        const size = partial.reduce((a, b) => a + b.length, 0)
        const data = new Uint8Array(size)
        let o = 0
        for (const part of partial) { data.set(part, o); o += part.length }
        packets.push({ data, page: i })
        partial = []; at += piece; piece = 0
      }
    }
    if (piece) { partial.push(p.body.subarray(at, at + piece)) }
  })
  const head = packets[0]?.data
  if (!head || head.length < 19 || new TextDecoder().decode(head.subarray(0, 8)) !== 'OpusHead') throw new Error('not an Ogg Opus file')
  if (!packets[1] || new TextDecoder().decode(packets[1].data.subarray(0, 8)) !== 'OpusTags') throw new Error('Ogg Opus file without its tags')
  const stereo = head[9] === 2
  if (head[9] !== 1 && head[9] !== 2) throw new Error(`Ogg Opus with ${head[9]} channels`)
  const preSkip = head[10] | (head[11] << 8)
  const firstAudioPage = packets[1].page + 1
  const audio = packets.slice(2)
  // each packet's end sample: a page's granule is the end of the last packet completed on it
  const ends: number[] = new Array(audio.length)
  for (let i = audio.length - 1; i >= 0; i--) {
    const last = i === audio.length - 1 || audio[i + 1].page !== audio[i].page
    ends[i] = last ? Number(pages[audio[i].page].granule) : ends[i + 1] - opusSamples(audio[i + 1].data)
  }
  const from = fromMs * 48 + preSkip, to = toMs * 48 + preSkip
  let changed = 0
  const out = audio.map((p, i) => {
    const n = opusSamples(p.data)
    const start = ends[i] - n
    if (n > 0 && start < to && ends[i] > from) { changed++; return silentOpusPacket(n, stereo) }
    return p.data
  })
  if (!changed) return null
  // the header pages as they were; the audio packets on pages again, a page per original page where it fits
  const chunks: Uint8Array[] = [buf.subarray(0, pages[firstAudioPage - 1].end)]
  const serial = pages[0].serial
  let seq = pages[firstAudioPage - 1].seq + 1
  let i = 0
  while (i < out.length) {
    const page = audio[i].page
    // a page starts mid-packet only when a packet needs more than the 255 lacing values one page holds
    let lacing: number[] = [], body: Uint8Array[] = [], granule = -1n, continued = false
    const flush = (last: boolean) => {
      const size = body.reduce((a, b) => a + b.length, 0)
      const joined = new Uint8Array(size)
      let o = 0
      for (const b of body) { joined.set(b, o); o += b.length }
      chunks.push(pageBytes({ flags: (continued ? 1 : 0) | (last ? 4 : 0), granule, serial, seq: seq++, lacing, body: joined }))
      continued = lacing[lacing.length - 1] === 255
      lacing = []; body = []; granule = -1n
    }
    for (; i < out.length && audio[i].page === page; i++) {
      const pl = lacingOf(out[i].length)
      let at = 0
      for (let k = 0; k < pl.length; k++) {
        if (lacing.length === 255) flush(false)
        lacing.push(pl[k]); body.push(out[i].subarray(at, at + pl[k])); at += pl[k]
        if (k === pl.length - 1) granule = BigInt(ends[i])
      }
    }
    flush(i >= out.length && (pages[pages.length - 1].flags & 4) !== 0)
  }
  const size = chunks.reduce((a, b) => a + b.length, 0)
  const bytes = new Uint8Array(size)
  let o = 0
  for (const c of chunks) { bytes.set(c, o); o += c.length }
  return { bytes, packets: changed }
}

/** A PCM WAV file with [fromMs, toMs) zeroed; null when the stretch is outside it */
export function silenceWav(buf: Uint8Array, fromMs: number, toMs: number): { bytes: Uint8Array } | null {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const tag = (at: number) => String.fromCharCode(buf[at], buf[at + 1], buf[at + 2], buf[at + 3])
  if (buf.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('not a WAV file')
  let at = 12, fmt: { channels: number; rate: number; bytes: number } | undefined, data: { at: number; size: number } | undefined
  while (at + 8 <= buf.length) {
    const id = tag(at), size = view.getUint32(at + 4, true)
    if (id === 'fmt ') fmt = { channels: view.getUint16(at + 10, true), rate: view.getUint32(at + 12, true), bytes: view.getUint16(at + 22, true) / 8 }
    if (id === 'data') { data = { at: at + 8, size: Math.min(size, buf.length - at - 8) }; break }
    at += 8 + size + (size & 1)
  }
  if (!fmt || !data || !fmt.rate || !fmt.channels || !fmt.bytes) throw new Error('WAV file without its format or samples')
  const frame = fmt.channels * fmt.bytes
  const frames = Math.floor(data.size / frame)
  const a = Math.max(0, Math.floor(fromMs * fmt.rate / 1000)), b = Math.min(frames, Math.ceil(toMs * fmt.rate / 1000))
  if (b <= a) return null
  const bytes = buf.slice()
  bytes.fill(fmt.bytes === 1 ? 128 : 0, data.at + a * frame, data.at + b * frame)
  return { bytes }
}
