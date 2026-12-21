// The page for watching a transcript as it is written: /live lists what is live (it asks for a member's key),
// /live/<id>#k=<key> opens one from a link. Words are only ever put on the page as text, never as markup.
import { createHash } from 'node:crypto'

const style = `
:root { color-scheme: light dark; font: 16px/1.5 system-ui, sans-serif; }
body { margin: 0 auto; max-width: 46rem; padding: 1.5rem 1rem 6rem; }
h1 { font-size: 1.25rem; margin: 0; }
#meta { color: GrayText; font-size: .875rem; margin: .25rem 0 1.5rem; }
.line { margin: 0 0 .75rem; }
.who { display: block; font-size: .8125rem; font-weight: 600; color: GrayText; }
.partial { opacity: .55; }
form { display: flex; gap: .5rem; margin: 1rem 0; }
input { flex: 1; font: inherit; padding: .4rem .6rem; }
button { font: inherit; padding: .4rem .9rem; }
ul { padding: 0; list-style: none; }
li { margin: 0 0 .5rem; }
#said { color: GrayText; }
details { margin: 0 0 1rem; } summary { cursor: pointer; font-weight: 600; } .text { white-space: pre-wrap; margin: .5rem 0 0; }
`

const script = `
const $ = (id) => document.getElementById(id)
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e }
const id = (/^\\/live\\/([\\w-]{1,64})$/.exec(location.pathname) || [])[1]
const linkKey = (/[#&]k=([\\w-]{43})/.exec(location.hash) || [])[1]
const memberKey = () => sessionStorage.getItem('team-key') || ''
const headers = () => linkKey ? { 'X-View-Key': linkKey } : { Authorization: 'Bearer ' + memberKey() }
const say = (text) => { $('said').textContent = text }
const time = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

function askKey(then) {
  $('key').hidden = false
  $('key').onsubmit = (e) => {
    e.preventDefault()
    const v = $('key-input').value.trim()
    if (!/^[\\w-]{43}$/.test(v)) { say('That is not an access key.'); return }
    sessionStorage.setItem('team-key', v); $('key').hidden = true; say(''); then()
  }
}

async function list() {
  $('title').textContent = 'Live transcripts'
  if (!memberKey()) return askKey(list)
  let r
  try { r = await fetch('/v1/live', { headers: headers() }) } catch { say('The server did not answer. Trying again.'); return setTimeout(list, 5000) }
  if (r.status === 401) { sessionStorage.removeItem('team-key'); say('That key was not accepted.'); return askKey(list) }
  const all = (await r.json()).live
  const ul = $('list'); ul.replaceChildren()
  for (const s of all) {
    const li = el('li'), a = el('a', '', s.title || 'Untitled meeting')
    a.href = '/live/' + s.id
    li.append(a, el('span', '', '  ' + s.owner + ', ' + time(s.startedAt) + (s.ended ? ' (ended)' : '')))
    ul.append(li)
  }
  say(all.length ? '' : 'Nothing is being shared live right now.')
  setTimeout(list, 10000)
}

const lines = new Map()
let partial = null, owner = ''
function text(part, value) { $(part + '-box').hidden = !value; $(part).textContent = value || '' }
function who(l) { return l.mine ? owner : (l.speaker || 'Others') }
function draw() {
  const near = innerHeight + scrollY >= document.body.offsetHeight - 80
  const box = $('lines'); box.replaceChildren()
  let last = null
  for (const l of [...lines.values()].sort((a, b) => a.startMs - b.startMs)) {
    const p = el('p', 'line')
    if (who(l) !== last) p.append(el('span', 'who', who(l)))
    p.append(l.text); box.append(p); last = who(l)
  }
  if (partial && partial.text) { const p = el('p', 'line partial'); p.append(el('span', 'who', partial.mine ? owner : 'Others'), partial.text); box.append(p) }
  if (near) scrollTo(0, document.body.scrollHeight)
}
function on(name, d) {
  if (name === 'snapshot') {
    owner = d.owner; lines.clear(); for (const l of d.lines) lines.set(l.key, l); partial = d.partial
    $('title').textContent = d.title || 'Untitled meeting'; document.title = d.title || 'Live transcript'
    $('meta').textContent = 'Shared by ' + d.owner + ', started ' + time(d.startedAt); say(d.ended ? 'The recording has ended.' : '')
  } else if (name === 'lines') { for (const l of d.lines) lines.set(l.key, l); partial = null }
  else if (name === 'partial') partial = d.partial
  else if (name === 'title') { $('title').textContent = d.title; document.title = d.title }
  else if (name === 'ended') { partial = null; say('The recording has ended.') }
  else if (name === 'resumed') say('')
  if (name === 'snapshot' || name === 'notes') { text('summary', d.summary); text('notes', d.notes) }
  draw()
}
async function watch() {
  if (!linkKey && !memberKey()) return askKey(watch)
  let r
  try { r = await fetch('/v1/live/' + id + '/events', { headers: headers() }) } catch { say('The server did not answer. Trying again.'); return setTimeout(watch, 3000) }
  if (r.status === 401) { if (linkKey) return say('This link does not open a live transcript. It may have ended more than an hour ago.'); sessionStorage.removeItem('team-key'); say('That key was not accepted.'); return askKey(watch) }
  if (r.status === 404) return say('This transcript is not live. It may have ended more than an hour ago.')
  if (!r.ok) { say('The server refused. Trying again.'); return setTimeout(watch, 5000) }
  const reader = r.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += value
      let cut
      while ((cut = buffer.indexOf('\\n\\n')) >= 0) {
        const block = buffer.slice(0, cut); buffer = buffer.slice(cut + 2)
        const name = (/^event: (.*)$/m.exec(block) || [])[1], data = (/^data: (.*)$/m.exec(block) || [])[1]
        if (name && data) on(name, JSON.parse(data))
      }
    }
  } catch { /* the connection dropped: connect again below */ }
  say('Connection lost. Connecting again.'); setTimeout(watch, 2000)
}
id ? watch() : list()
`

const hash = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`
/** only this page's own script and style run, and it talks to nothing but this server */
export const livePageCsp = `default-src 'none'; script-src ${hash(script)}; style-src ${hash(style)}; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
export const livePage = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Live transcript</title><style>${style}</style></head>
<body><h1 id="title"></h1><p id="meta"></p>
<form id="key" hidden><input id="key-input" type="password" autocomplete="off" aria-label="Access key" placeholder="Your access key"><button>Open</button></form>
<ul id="list"></ul><details id="summary-box" open hidden><summary>Summary</summary><div id="summary" class="text"></div></details><details id="notes-box" hidden><summary>Notes</summary><div id="notes" class="text"></div></details><div id="lines"></div><p id="said" role="status"></p>
<script>${script}</script></body></html>`
