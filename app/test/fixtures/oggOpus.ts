import { oggCrc, opusSamples } from '../../src/main/audioTrim'

/** an Ogg Opus file from packets: the two header pages, then `perPage` audio packets a page */
export function oggOpus(packets: Uint8Array[], o: { perPage?: number; channels?: number; preSkip?: number } = {}): Uint8Array {
  const head = new Uint8Array(19)
  head.set(new TextEncoder().encode('OpusHead')); head[8] = 1; head[9] = o.channels ?? 1
  head[10] = (o.preSkip ?? 312) & 0xff; head[11] = (o.preSkip ?? 312) >> 8
  const tags = new Uint8Array([...new TextEncoder().encode('OpusTags'), 4, 0, 0, 0, 116, 101, 115, 116, 0, 0, 0, 0])
  const pages: Uint8Array[] = []
  let seq = 0, granule = BigInt(o.preSkip ?? 312) * 0n
  const page = (ps: Uint8Array[], g: bigint, flags: number) => {
    const lacing = ps.flatMap((p) => [...Array<number>(Math.floor(p.length / 255)).fill(255), p.length % 255])
    const body = ps.reduce((a, b) => a + b.length, 0)
    const out = new Uint8Array(27 + lacing.length + body)
    const v = new DataView(out.buffer)
    out.set([0x4f, 0x67, 0x67, 0x53, 0, flags]); v.setBigInt64(6, g, true); v.setUint32(14, 7, true); v.setUint32(18, seq++, true)
    out[26] = lacing.length; out.set(lacing, 27)
    let at = 27 + lacing.length
    for (const p of ps) { out.set(p, at); at += p.length }
    v.setUint32(22, oggCrc(out), true)
    pages.push(out)
  }
  page([head], 0n, 2); page([tags], 0n, 0)
  const per = o.perPage ?? 10
  for (let i = 0; i < packets.length; i += per) {
    const ps = packets.slice(i, i + per)
    for (const p of ps) granule += BigInt(opusSamples(p))
    page(ps, granule, i + per >= packets.length ? 4 : 0)
  }
  const size = pages.reduce((a, b) => a + b.length, 0)
  const out = new Uint8Array(size)
  let at = 0
  for (const p of pages) { out.set(p, at); at += p.length }
  return out
}
