// Builds dataset.json and queries.json from the hand-written meetings (meetings-a.mjs, meetings-b.mjs) and queries below.
// Deterministic (seeded). Run from app/:  node scripts/meaning-calibration/build-dataset.mjs
// Small talk, process chatter and tangents are interleaved among each meeting's topical turns, so a topic is spread
// through a long transcript the way it is in a real one.
import { writeFileSync } from 'node:fs'
import { A } from './meetings-a.mjs'
import { B } from './meetings-b.mjs'

const here = new URL('.', import.meta.url).pathname
let seed = 20260101
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32)
const pick = (xs) => xs[Math.floor(rnd() * xs.length)]
const words = (s) => s.split(/\s+/).filter(Boolean).length

const FILLER = [
  "Sorry I'm a couple minutes late, my last call ran over.", 'Can everyone hear me okay? I think my mic is acting up again.', "You're on mute, {n}.",
  'Let me share my screen real quick. Can you see it?', 'Yeah, we can see it.', 'Did you guys see the game last night? That last quarter was unreal.',
  'Ugh, the traffic this morning was brutal, it took me like fifty minutes.', 'Okay, so, um, where were we?', 'Right, right.', 'Yeah, totally.',
  'I mean, that makes sense, I guess.', 'Sorry, my dog is barking, give me one second.', "It's pouring outside, I forgot my umbrella.",
  'How was your weekend, by the way? Did you get out of the house at all?', "We just painted the kitchen, so it's a mess at home right now.",
  'Anyway, sorry, tangent.', "Hold on, someone's at the door. Be right back.", 'I need more coffee for this one.',
  "Okay, let's try to keep this to thirty minutes, I have a hard stop at the top of the hour.", "Can we take that offline? I don't want to burn everybody's time.",
  'Mm-hmm.', 'Okay, cool. Cool cool cool.', 'Let me pull up the doc, one sec... okay, here.', 'That reminds me, did anyone ever reply to that email thread from last week?',
  "I'll follow up on that after the call, put it in the notes.", "Honestly I could not tell you, I'd have to look.", "Yeah, no, I hear you.",
  'Sorry, can you say that again? You cut out for a second.', "It's funny, my cousin just moved to Denver and says the snow there is already crazy.",
  "Did you try that new sandwich place on the corner? It's actually pretty good.", "Let's circle back on that.",
  'Right, so the other thing is, um, and this is kind of random, but I keep forgetting to ask.', 'Uh, yeah, so, I think, um, yeah.',
  'Okay. Sounds good. Thanks, {n}.', "I'll send a calendar invite for the follow up after this.", "Is anyone else's wifi really slow today or is it just me?",
  "Ha, yeah, that's fair.", 'Wait, are we recording this? Okay good.', 'Let me grab some water, keep going.',
]

const meetings = [...A, ...B].map((m, i) => {
  const people = [...new Set(m.turns.map((t) => t.split(': ')[0]))]
  const turns = m.turns.map((t) => { const k = t.indexOf(': '); return { speaker: t.slice(0, k), text: t.slice(k + 2) } })
  let total = turns.reduce((n, t) => n + words(t.text), 0)
  while (total < m.pad) {
    const speaker = pick(people)
    const others = people.filter((p) => p !== speaker && p !== 'You' && p !== 'Them')
    const text = pick(FILLER).replace('{n}', others.length ? pick(others) : 'everyone')
    turns.splice(1 + Math.floor(rnd() * turns.length), 0, { speaker, text })
    total += words(text)
  }
  const startMs = Date.UTC(2026, 8, 1 + i) // distinct days; the position only orders the library
  return { id: m.id, title: m.title, startMs, transcript: turns, notes: m.notes ?? '', summary: m.summary ?? '' }
})
writeFileSync(`${here}dataset.json`, JSON.stringify({ meetings }))

// ---- queries -------------------------------------------------------------------------------------------------
// type: paraphrase | topic | exact | name | noise
// relevant: meetings that answer the query. maybe: arguable meetings, counted as neither right nor wrong.
// exact and name queries take their relevant list from a literal match over the whole meeting text (match), so
// the label is the keyword truth and the score shows what meaning search does with a term it should also find.
const P = (query, relevant, maybe = []) => ({ type: 'paraphrase', query, relevant, maybe })
const T = (query, relevant, maybe = []) => ({ type: 'topic', query, relevant, maybe })
const X = (query, match) => ({ type: 'exact', query, match })
const N = (query, match) => ({ type: 'name', query, match: match ?? query })
const Z = (query) => ({ type: 'noise', query, relevant: [], maybe: [] })
const raw = [
  P('are we spending too much on servers', ['m01', 'm02', 'm03'], ['m25']),
  P('who said they were exhausted from work', ['m15', 'm17'], ['m29']),
  P('customer complaint about people being signed out', ['m10', 'm11', 'm12']),
  P('when do we make the job offer', ['m07'], ['m08', 'm09']),
  P('what is the fallback if the move to the new platform goes badly', ['m05'], ['m04']),
  P('why was the website down for almost an hour', ['m06'], ['m28']),
  P('results of the simulated hacking by outside testers', ['m19'], ['m18']),
  P('how much should we charge each user', ['m20'], ['m21', 'm22']),
  P('a customer wants money off for a bigger purchase', ['m21']),
  P('customers who might not renew', ['m22']),
  P('where are we going for the company trip', ['m23', 'm24']),
  P('which supplier wants to raise our bill', ['m25']),
  P('when the main database died and the standby took over', ['m28']),
  P('should we build a phone app', ['m30'], ['m45']),
  P('why do new users give up early', ['m31']),
  P('making the product usable for blind people', ['m32']),
  P('people cannot find old conversations', ['m33'], ['m34']),
  P('how are we turning text into numbers for retrieval', ['m34']),
  P('tests that fail randomly', ['m44']),
  P('apple turned down our release', ['m45']),
  P('feedback on the person we interviewed', ['m07', 'm08']),
  P('legal risks in a contract', ['m27']),
  P('someone wants a bigger title and more responsibility', ['m16']),
  P('compliance certification that enterprise buyers ask for', ['m18'], ['m19', 'm21', 'm46', 'm27']),
  P('running shoes and a sore knee', ['m36']),
  P('school and vacation plans with the family', ['m37']),
  P('what are our goals for the last three months of the year', ['m42']),
  P('text message reminders for customers', ['m26']),
  P('summer jobs for students', ['m43']),
  P('hotel and giveaways for the conference booth', ['m14']),
  P('changing how the company looks visually', ['m13'], ['m14', 'm40']),
  P('the nightly data job keeps breaking', ['m35']),
  P('how are sales forecasts looking', ['m46']),
  P('company wide update on revenue and new hires', ['m40']),
  T('What did we decide about the Kubernetes migration timeline?', ['m04', 'm05'], ['m06']),
  T('Who are we hiring for backend engineering?', ['m07', 'm08', 'm09']),
  T('What was the root cause of the outage?', ['m06', 'm28'], ['m29']),
  T('What are the action items from the cloud budget discussion?', ['m01', 'm02', 'm03']),
  T('What is the plan for the Acme logouts?', ['m10', 'm11', 'm12']),
  T('What do customers say about search?', ['m33'], ['m34']),
  T('What was discussed about pricing for Enterprise?', ['m20', 'm21'], ['m22']),
  T('Did we talk about SOC 2?', ['m18', 'm21', 'm42'], ['m19', 'm46', 'm27']),
  T('What was the feedback on the offsite?', ['m24'], ['m23']),
  T('How is the rebrand going?', ['m13'], ['m14', 'm40']),
  T('Which meetings talked about on-call?', ['m15', 'm17', 'm29'], ['m06', 'm07', 'm28']),
  T('What did we say about the mobile app?', ['m30', 'm45'], ['m40']),
  T('What were the results of the user research?', ['m33'], ['m39', 'm31']),
  T('How can we reduce CI build time?', ['m44']),
  T('What are the risks in the Globex deal?', ['m21'], ['m12', 'm46']),
  X('Helm charts', /\bHelm\b/i), X('PgBouncer', /PgBouncer/i), X('SAML', /\bSAML\b/), X('10DLC', /10DLC/), X('SOC 2', /SOC 2/),
  X('TestFlight', /TestFlight/i), X('WCAG', /WCAG/), X('Terraform', /Terraform/i), X('Airflow', /Airflow/i), X('cert-manager', /cert-manager/i),
  X('Pinwheel', /Pinwheel/), X('Hartwell', /Hartwell/), X('Prescott', /Prescott/), X('p99 latency', /p99/i), X('HAR file', /\bHAR\b/),
  X('savings plan', /savings plan/i), X('Series B', /Series B/),
  N('Priya', /\bPriya\b/), N('Marcus', /\bMarcus\b/), N('Dana', /\bDana\b/), N('Hugo', /\bHugo\b/), N('Fatima', /\bFatima\b/), N('Elena', /\bElena\b/),
  N('Wei', /\bWei\b/), N('Keiko', /\bKeiko\b/), N('Jordan', /\bJordan\b/), N('Olivia', /\bOlivia\b/), N('Rohan', /\bRohan\b/), N('Chris', /\bChris\b/),
  Z('okay'), Z('hello'), Z('thanks'), Z('yes'), Z('the'), Z('good'), Z('sorry'), Z('sounds good'), Z('no worries'), Z('meeting'), Z('stuff'), Z('um'),
  Z('bye'), Z('weather in paris'), Z('recipe for lasagna'), Z('what is the capital of Australia'), Z('how tall is mount everest'),
  Z('bitcoin price today'), Z('best pizza near me'), Z('football scores'), Z('quantum physics lecture notes'), Z('yoga class schedule'),
]
const full = (m) => `${m.title}\n${m.transcript.map((t) => `${t.speaker}: ${t.text}`).join('\n')}\n${m.notes}\n${m.summary}`
const queries = raw.map((q) => {
  if (!q.match) return q
  const relevant = meetings.filter((m) => q.match.test(full(m))).map((m) => m.id)
  if (!relevant.length) throw new Error(`query "${q.query}" matches no meeting`)
  return { type: q.type, query: q.query, relevant, maybe: [] }
})
for (const q of queries) for (const id of [...q.relevant, ...q.maybe]) if (!meetings.some((m) => m.id === id)) throw new Error(`unknown id ${id} in "${q.query}"`)
writeFileSync(`${here}queries.json`, JSON.stringify({ queries }))
const by = {}
for (const q of queries) by[q.type] = (by[q.type] ?? 0) + 1
console.log(`${meetings.length} meetings, ${queries.length} queries`, by)
