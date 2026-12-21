// Watch a live transcript in a terminal:
//   node src/cli.ts 'http://team:3200/live/<id>#k=<key>'      a meeting's link: no access key needed
//   TEAM_KEY=<access key> node src/cli.ts http://team:3200     what is live now
//   TEAM_KEY=<access key> node src/cli.ts http://team:3200 <id>
// --notes and --summary print the owner's notes and the summary each time they change. It ends with the recording.
import { styleText } from 'node:util'

const args = process.argv.slice(2), flags = new Set(args.filter((a) => a.startsWith('--'))), [where, given] = args.filter((a) => !a.startsWith('--'))
const usage = () => { console.error("Usage: node src/cli.ts '<live link>' | <server> [meeting id]   (TEAM_KEY for a server) [--notes] [--summary]"); process.exit(2) }
if (!where) usage()
let url: URL
try { url = new URL(where) } catch { usage(); throw 0 }
if (url.protocol !== 'http:' && url.protocol !== 'https:') usage()
const link = /^\/live\/([\w-]{1,64})$/.exec(url.pathname), linkKey = /[#&]k=([\w-]{43})/.exec(url.hash)?.[1]
const memberKey = process.env.TEAM_KEY?.trim()
const id = link?.[1] ?? given
const headers: Record<string, string> = linkKey ? { 'X-View-Key': linkKey } : memberKey ? { Authorization: `Bearer ${memberKey}` } : {}
if (!linkKey && !memberKey) { console.error('Give a live link, or set TEAM_KEY to your access key.'); process.exit(2) }
if (id !== undefined && !/^[\w-]{1,64}$/.test(id)) usage()
const base = url.origin
const time = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
// what the server sends is printed as text, with control characters taken out so it can't drive the terminal
const clean = (text: unknown) => String(text ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')

async function list() {
  const r = await fetch(`${base}/v1/live`, { headers })
  if (r.status === 401) { console.error('The server did not accept that key.'); process.exit(1) }
  if (!r.ok) { console.error(`The server answered ${r.status}.`); process.exit(1) }
  const live = (await r.json()).live as Array<{ id: string; title: string; owner: string; startedAt: number; ended: boolean }>
  if (!live.length) { console.log('Nothing is live right now.'); return }
  for (const s of live) console.log(`${s.id}  ${clean(s.title) || 'Untitled meeting'}  (${clean(s.owner)}, ${time(s.startedAt)}${s.ended ? ', ended' : ''})`)
}

type Line = { key: string; startMs: number; speaker: string | null; mine: boolean; text: string }
async function watch(meeting: string) {
  const printed = new Map<string, string>()
  let owner = '', last = '', notes: string | undefined, summary: string | null | undefined, partialShown = false
  const clearPartial = () => { if (partialShown && process.stdout.isTTY) process.stdout.write('\r\x1b[2K'); partialShown = false }
  const who = (l: { mine: boolean; speaker?: string | null }) => l.mine ? owner : l.speaker || 'Others'
  const print = (l: Line) => {
    if (printed.get(l.key) === l.text) return
    clearPartial()
    const name = clean(who(l))
    if (name !== last) { console.log(styleText('bold', `\n${name}`)); last = name }
    console.log((printed.has(l.key) ? styleText('dim', '(corrected) ') : '') + clean(l.text))
    printed.set(l.key, l.text)
  }
  const show = (n: string, s: string | null) => {
    if (flags.has('--summary') && s && s !== summary) { clearPartial(); console.log(styleText('bold', '\n── Summary ──\n') + clean(s)) }
    if (flags.has('--notes') && n && n !== notes) { clearPartial(); console.log(styleText('bold', '\n── Notes ──\n') + clean(n)) }
    notes = n; summary = s
  }
  for (let attempt = 0; ; attempt++) {
    let r: Response
    try { r = await fetch(`${base}/v1/live/${meeting}/events`, { headers }) } catch { console.error('The server did not answer. Trying again.'); await new Promise((d) => setTimeout(d, 3000)); continue }
    if (r.status === 401) { console.error(linkKey ? 'This link does not open a live transcript. It may have ended more than an hour ago.' : 'The server did not accept that key.'); process.exit(1) }
    if (r.status === 404) { console.error('This transcript is not live. It may have ended more than an hour ago.'); process.exit(1) }
    if (!r.ok) { console.error(`The server answered ${r.status}. Trying again.`); await new Promise((d) => setTimeout(d, 5000)); continue }
    const reader = r.body!.pipeThrough(new TextDecoderStream()).getReader()
    let buffer = '', ended = false
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += value
        let cut: number
        while ((cut = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, cut); buffer = buffer.slice(cut + 2)
          const name = /^event: (.*)$/m.exec(block)?.[1], data = /^data: (.*)$/m.exec(block)?.[1]
          if (!name || !data) continue
          const d = JSON.parse(data)
          if (name === 'snapshot') {
            owner = d.owner
            if (attempt === 0) console.log(styleText('bold', clean(d.title) || 'Untitled meeting') + styleText('dim', `  shared by ${clean(d.owner)}, started ${time(d.startedAt)}`))
            for (const l of (d.lines as Line[]).sort((a, b) => a.startMs - b.startMs)) print(l)
            show(d.notes, d.summary)
            ended = d.ended
          } else if (name === 'lines') for (const l of d.lines as Line[]) print(l)
          else if (name === 'partial') {
            if (process.stdout.isTTY) { clearPartial(); if (d.partial?.text) { process.stdout.write(styleText('dim', `${clean(who(d.partial))}: ${clean(d.partial.text)}`.slice(0, (process.stdout.columns || 80) - 1))); partialShown = true } }
          } else if (name === 'notes') show(d.notes, d.summary)
          else if (name === 'ended') { ended = true; clearPartial(); console.log(styleText('dim', '\nThe recording has ended.')) }
          else if (name === 'resumed') { ended = false; console.log(styleText('dim', '\nRecording again.')) }
        }
        // stay for the summary when it was asked for: it is written after the recording stops
        if (ended && !(flags.has('--summary') && !summary)) { await reader.cancel(); return }
      }
    } catch { /* dropped: connect again */ }
    clearPartial()
    console.error('Connection lost. Connecting again.')
    await new Promise((d) => setTimeout(d, 2000))
  }
}

if (id) await watch(id); else await list()
