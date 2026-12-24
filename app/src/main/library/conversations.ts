import { randomUUID } from 'node:crypto'
import { approvedMoveTarget } from './agentActions'
import { restoreMeetingTitle } from '../meeting'
import type { Store } from '../store'
import type { NotesModel } from '../notes/model'
import type { Queue } from '../notes/queue'
import { ask as askMeeting, warm as warmMeeting, HISTORY_TURNS, ANSWER_TOKENS } from '../chat'
import { meetingWords, respell, spellingLine } from '../vocab'
import type { ConversationSummary, ConversationTurn, ConversationView, LibrarySource } from '../../shared/types'
import type { Library } from './store'
import type { Indexer } from './indexer'
import type { Embedder } from './embedder'
import { retrieve, type Item } from './retrieve'
import { withoutPreamble } from '../../shared/answerPreamble'
import { byMeeting, libraryPrompt, type History } from './prompt'
import { citedIn, tidyCitations, tidyAgentCitations } from '../../shared/citations'
import { AGENT_CPU_MS, runAgent } from './agent'
import { createAskTools, type AskThread } from './agentTools'
import { recordAgentStep, type AgentStep } from '../../shared/askAgent'
import { attachContext } from '../../shared/askContext'
import { NotesAiError } from '../notesAi/error'

/** room kept for the tokenizer guessing low */
const MARGIN_TOKENS = 256
/** the answer goes to the window at most this often while it is written */
const SEND_EVERY_MS = 50
/** a conversation is named after its first question, cut at a word */
const TITLE_CHARS = 56
/** opening the same meeting's Ask again within this reads nothing more */
const WARM_AGAIN_MS = 30_000

export const titleOf = (q: string) => {
  const one = q.replace(/\s+/g, ' ').trim()
  return one.length <= TITLE_CHARS ? one : one.slice(0, TITLE_CHARS).replace(/\s+\S*$/, '') + '…'
}

type AskOptions = { scope?: string[]; openMeetingId?: string; onText?: (text: string) => void; signal?: AbortSignal }

type Deps = {
  search?: AskThread
  store: Pick<Store, 'meeting' | 'notes' | 'segments' | 'segmentHits' | 'speakerOrder' | 'searchLines' | 'searchMatches' | 'folders' | 'foldersOf' | 'folderMeetingIds' | 'writeAtomically' | 'addToFolder' | 'removeFromFolder' | 'folderSuggestion' | 'reopenFolderSuggestion' | 'canUndoMove'>; library: Library; indexer: Pick<Indexer, 'ensure' | 'vectors'>; embedder: Pick<Embedder, 'query' | 'ready'>
  queue: Pick<Queue, 'enqueue'>; model: Pick<NotesModel, 'llm'> & Partial<Pick<NotesModel, 'needsLoad'>>
  /** the notes model runs without the graphics card: Ask gets AGENT_CPU_MS */
  onProcessor?: () => boolean
  send: (v: ConversationView) => void
  sendList: (l: ConversationSummary[]) => void
  foldersChanged?: () => void
  /** a small Mac is recording: answers wait for the meeting to end */
  waitsForMeeting: () => boolean
  /** first run: the notes model is still downloading */
  waitsForModel: () => boolean
  /** reading a meeting in ahead of a question is fine now (no recording that needs the room) */
  warmAllowed?: () => boolean
  onAgentRead?: (trace: import('./agent').AgentReadTrace) => void
  betaEnabled?: () => boolean
  agentEnabled?: () => boolean
  locale?: () => string | undefined
  now?: () => number
}

/**
 * Chat across meetings: saved conversations, each question answered through the model queue as a `chat` job
 * (recording still comes first), from what retrieve() finds. The answer streams to the window with its sources, so
 * citations become links as they arrive. One question at a time per conversation.
 */
export function hookConversations(p: Deps) {
  const now = p.now ?? Date.now
  const open = new Map<string, ConversationTurn[]>()
  // The head owns Stop. Sent follow-ups already have a saved turn, but wait to enter the model queue.
  type Request = { turn: ConversationTurn; ac: AbortController; scope?: string[]; start?: () => void }
  const running = new Map<string, Request[]>()
  const turns = (id: string) => {
    let list = open.get(id)
    if (!list) {
      // Only a question that was waiting for the download resumes after a restart.
      list = p.library.turns(id).map((t): ConversationTurn => {
        // For a move the card is the whole reply.
        const answered = t.answer || t.steps?.some(s => s.action?.kind === 'move')
        return { id: t.id, question: t.question, answer: t.answer, scope: t.scope, askBeta: t.askBeta, steps: t.steps,
          status: t.waitingModel ? 'waiting' : t.stopped || !answered ? 'stopped' : 'done', sources: t.sources }
      })
      open.set(id, list)
    }
    return list
  }
  const waitsForTranscript = (chips: import('../../shared/askContext').ContextChip[]) =>
    chips.some(chip => chip.kind === 'meeting' && p.store.meeting(chip.id)?.transcriptionDeferred)
  const actionStep = (turn: ConversationTurn) => turn.steps?.find(s => s.action)
  const canUndo = (turn: ConversationTurn) => {
    const change = actionStep(turn)?.action
    if (!change || change.undone) return false
    if (change.kind === 'move') return !!change.moveId && p.store.canUndoMove(change.folderId, change.meetingId, change.moveId)
    return p.library.canUndoRename(turn.id, change.meetingId, change.title)
  }
  const view = (id: string): ConversationView | undefined => {
    const c = p.library.conversation(id)
    return c && { ...(waitsForTranscript(attachContext(c.chips, c.draftChips)) ? { waitsForTranscript: true } : {}), askBeta: turns(id).find(t => t.status === 'waiting' || t.status === 'answering')?.askBeta ?? p.betaEnabled?.() === true, id, title: c.title, chips: p.library.describe(c.chips), draftChips: p.library.describe(c.firstChips === null ? c.chips : c.draftChips), firstChips: c.firstChips === null ? null : p.library.describe(c.firstChips), draft: c.draft, turns: turns(id).map((t) => ({ ...t, canUndo: canUndo(t), sources: [...t.sources] })), waitsForMeeting: p.waitsForMeeting(), waitsForModel: p.waitsForModel() }
  }
  const list = (): ConversationSummary[] => p.library.conversations().map((c) => ({ id: c.id, title: c.title, updatedAt: c.updatedAt, chips: p.library.describe(c.chips), draft: c.draft }))
  const push = (id: string) => { const v = view(id); if (v) p.send(v) }
  /** when each meeting was last read in ahead (or is being): opening it again soon after does nothing */
  const warmed = new Map<string, number>()
  /** the one meeting a conversation is about, or none */
  const singleOf = (chips: import('../../shared/askContext').ContextChip[], scope = p.library.scope(chips)) =>
    chips.length === 1 && chips[0].kind === 'meeting' && scope?.length === 1 && scope[0] === chips[0].id ? scope[0] : undefined

  /** the meetings an answer was about: those it cites, else all it was given (an answer saying nothing fits cites none) */
  const followOn = (t: ConversationTurn | undefined) => {
    if (!t) return undefined
    const cited = new Set(citedIn(t.answer)), used = t.sources.filter((s) => cited.has(s.n))
    return [...new Set((used.length ? used : t.sources).map((s) => s.meetingId))]
  }

  /** the sources that fit the room left, best first; a single one too big is cut */
  async function fit(llm: Awaited<ReturnType<NotesModel['llm']>>, items: Item[], question: string, history: History, spelling: string): Promise<{ items: Item[]; history: History }> {
    const total = llm.contextSize - ANSWER_TOKENS - MARGIN_TOKENS
    let recent = history.slice(-HISTORY_TURNS)
    const size = async (its: Item[], h: History) => (await llm.count([libraryPrompt({ items: its, question, history: h, now: now(), spelling })]))[0]
    // earlier turns go oldest first until they take at most a quarter of the room
    while (recent.length && (await size([], recent)) - (await size([], [])) > total / 4) recent = recent.slice(1)
    const base = await size([], recent)
    const each = await llm.count(items.map((i) => `${i.title} ${i.text}`))
    const kept: Item[] = []
    let used = base
    for (const [k, it] of items.entries()) {
      const n = each[k] + 24
      if (used + n <= total) { kept.push(it); used += n; continue }
      if (!kept.length) kept.push({ ...it, text: it.text.slice(0, Math.max(200, Math.floor(it.text.length * (total - used) / n))) + '\n…' })
      break
    }
    return { items: kept, history: recent }
  }

  /** Resuming or regenerating keeps the saved turn, its scope and only the history before it. */
  function ask(id: string | null, raw: string, o: AskOptions = {}, resume?: number): { id: string; done: Promise<void>; waitsForTranscript?: true } {
    const question = raw.trim().slice(0, 4000)
    if (id && !p.library.conversation(id)) throw new Error('Conversation not found')
    if (id && running.has(id) && (resume !== undefined || !turns(id).some(t => t.status === 'answering'))) throw new Error('An answer is already running')
    if (!question) return { id: id ?? '', done: Promise.resolve() }
    const cid = id ?? p.library.current([], true)
    const conversation = p.library.conversation(cid)!
    const previous = resume === undefined ? undefined : turns(cid).find(t => t.id === resume)
    if (resume !== undefined && !previous) throw new Error('Turn not found')
    const chips = previous ? previous.scope ?? conversation.chips : attachContext(conversation.chips, conversation.draftChips)
    if (waitsForTranscript(chips)) return { id: cid, done: Promise.resolve(), waitsForTranscript: true }
    if (!conversation.title) p.library.renameConversation(cid, titleOf(question))
    const scope = p.library.scope(chips) ?? o.scope
    const beta = previous?.status === 'waiting' ? previous.askBeta === true : p.betaEnabled?.() === true
    const agent = beta && p.agentEnabled?.() === true
    const meeting = singleOf(chips, scope)
    const single = agent ? undefined : meeting
    const target = !previous && meeting === o.openMeetingId ? meeting : undefined
    const all = turns(cid)
    // asking again after a failure replaces the failed turn
    while (all.at(-1)?.status === 'failed') {
      const last = all.at(-1)!
      if (actionStep(last) || beta && (previous || last.answer)) break
      if (beta) p.library.deleteTurn(last.id)
      all.pop()
    }
    let turn: ConversationTurn = { id: previous?.id ?? p.library.addTurn(cid, question, now(), p.waitsForModel()), question, answer: '', status: 'waiting', askBeta: beta, sources: [], scope: previous?.scope ?? p.library.describe(chips) }
    // Restarts replace reads, but a completed action belongs to the saved turn.
    const keepAction = (from: ConversationTurn) => from.steps?.filter(s => s.action)
    if (previous) { turn.steps = keepAction(previous); all[all.indexOf(previous)] = turn }
    else all.push(turn)
    p.library.setTurnMode(turn.id, beta)
    const ac = new AbortController()
    const abort = () => ac.abort()
    o.signal?.addEventListener('abort', abort, { once: true })
    if (o.signal?.aborted) abort()
    const requests = running.get(cid) ?? []
    const request: Request = { turn, ac, scope }
    requests.push(request)
    running.set(cid, requests)
    p.sendList(list())
    push(cid)

    let timer: NodeJS.Timeout | undefined, last = 0, over = false
    const flush = () => { if (timer) clearTimeout(timer); timer = undefined; last = Date.now(); if (!over) { push(cid); if (!ac.signal.aborted) o.onText?.(turn.answer) } }
    const later = () => {
      // a stopped job can still be finishing in the queue: the turn is settled, nothing more to show
      if (timer || over) return
      const wait = SEND_EVERY_MS - (Date.now() - last)
      if (wait <= 0) flush(); else timer = setTimeout(flush, wait)
    }
    let written = '', completed: string | undefined, agentStarted: number | undefined
    const settleActivity = () => {
      if (!turn.steps) return
      turn.steps = turn.steps.map((step, i) => ({ ...step,
        ...(i === 0 && agentStarted !== undefined ? { runDurationMs: Math.max(0, now() - agentStarted) } : {}),
        ...(step.call?.status === 'running' ? { call: { ...step.call, status: turn.status === 'failed' ? 'error' as const : 'cancelled' as const, durationMs: Math.max(0, now() - step.call.startedAt) } } : {}),
      }))
    }
    const askOne = async (meetingId: string, history: History) => {
      for await (const text of askMeeting(p, meetingId, question, history, {
        signal: ac.signal,
        onStart: () => { p.library.startTurn(turn.id); turn.status = 'answering'; turn.startedAt = now(); later() },
        onStep: (step) => { turn.step = step; later() },
        onRestart: () => { written = ''; completed = undefined; turn.answer = ''; turn.status = 'waiting'; turn.startedAt = undefined; turn.step = undefined; turn.steps = keepAction(turn); later() },
        onComplete: (answer, fallback) => { completed = answer; if (fallback) turn.fallback = fallback },
      })) { written += text; turn.answer = withoutPreamble(written, { streaming: true }); later() }
    }
    const usage = { offered: new Set<string>(), called: new Set<string>() }
    const askAcross = async (stop: AbortSignal, history: History, lastTurn?: ConversationTurn) => {
      if (ac.signal.aborted) return
      const signal = AbortSignal.any([stop, ac.signal])
      p.library.startTurn(turn.id)
      turn.status = 'answering'; turn.startedAt = now(); turn.step = { kind: 'searching' }; later()
      try {
        if (agent) {
          if (p.model.needsLoad?.()) { turn.step = { kind: 'loading' }; later() }
          const llm = await p.model.llm(signal)
          if (!llm.agent) throw new Error('Agent model unavailable')
          turn.steps = keepAction(turn) ?? []; turn.step = { kind: 'thinking' }
          agentStarted = turn.startedAt
          later()
          const priorAction = actionStep(turn)
          const save = (step: AgentStep) => p.library.saveAction(turn.id, recordAgentStep(turn.steps ?? [], step))
          // History skips stopped turns and approval cards. A correction must be adjacent.
          const preceding = all[all.indexOf(turn) - 1]
          const lastStep = preceding?.status === 'done' && preceding.answer ? preceding.steps?.at(-1) : undefined
          const got = await runAgent({
            usage, folderChoiceFor: lastStep?.kind === 'move' ? lastStep.folderChoiceFor : undefined,
            write: target ? { meetingId: target, store: p.store, save } : undefined,
            replay: !!previous || !!priorAction, priorAction,
            tools: createAskTools(p, { now: now(), scope, locale: p.locale?.() }, p.search),
            model: { contextSize: llm.contextSize, count: llm.count, turn: llm.agent },
            question, history, follow: followOn(lastTurn), now: now(), signal, ...(p.onProcessor?.() ? { budgetMs: AGENT_CPU_MS } : {}),
            onRead: p.onAgentRead,
            onStep: step => { if (!over) { turn.steps = recordAgentStep(turn.steps ?? [], step); flush() } },
            onSources: sources => { turn.sources = sources; later() },
            onReset: () => { written = ''; turn.answer = ''; later() },
            onToken: text => { written += text; turn.answer = withoutPreamble(written, { streaming: true }); later() },
          })
          completed = got.answer
          if (got.timedOut) ac.abort()
          return
        }
        const got = await retrieve(p, question, { now: now(), scope, context: lastTurn?.question, follow: followOn(lastTurn) })
        if (p.model.needsLoad?.()) { turn.step = { kind: 'loading' }; later() }
        const llm = await p.model.llm(signal)
        // the names of every meeting found, spelled right
        const words = got.items.map((i) => p.store.meeting(i.meetingId)).filter((m) => !!m).map((m) => meetingWords(m))
        // the person's jargon too, found meetings or none
        const { jargon } = meetingWords({ title: '', titleSource: 'generic', attendees: [] })
        const spelling = spellingLine({ title: '', names: words.flatMap((w) => w.names), companies: words.flatMap((w) => w.companies), ...(jargon ? { jargon } : {}) })
        const fitted = await fit(llm, got.items, question, history, spelling)
        const items = byMeeting(fitted.items), recent = fitted.history
        turn.sources = items.map((i, k): LibrarySource => {
          const source: LibrarySource = { n: k + 1, meetingId: i.meetingId, title: i.title, startedAt: i.startedAt, atMs: i.atMs, excerpt: i.text }
          const range = i.transcriptRange, meeting = p.store.meeting(i.meetingId)
          if (range && meeting) source.transcript = {
            speakers: p.store.speakerOrder(i.meetingId),
            lines: p.store.segments(i.meetingId).filter(s => s.startMs >= range.startMs && s.startMs < range.endMs)
              .map(({ text, track, speaker, startMs }) => ({ text: respell(text, meetingWords(meeting)), track, speaker, startMs })),
          }
          return source
        })
        const found = [...new Set(items.map((i) => i.meetingId))]
        turn.step = { kind: 'reading', meetings: found.length, ...(found.length ? { title: items[0].title } : {}) }
        // the sources go out at once, so citations become links as they are written
        if (!over) flush()
        if (signal.aborted) return
        const answer = await llm.chat(libraryPrompt({ items, question, history: recent, now: now(), spelling }), (t) => {
          if (signal.aborted) return
          written += t; turn.answer = withoutPreamble(written, { streaming: true }); later()
        }, { maxTokens: ANSWER_TOKENS })
        if (!signal.aborted) { completed = answer; const fallback = llm.fallback?.(); if (fallback) turn.fallback = fallback }
      } finally {
        // stopped by the queue alone (a recording needs the room): it starts over later, so what was written goes
        if (stop.aborted && !ac.signal.aborted) { written = ''; completed = undefined; turn.answer = ''; turn.sources = []; turn.status = 'waiting'; turn.startedAt = undefined; turn.step = undefined; turn.steps = keepAction(turn); later() }
      }
    }

    const finished = (async () => {
      if (requests[0] !== request) await new Promise<void>(resolve => { request.start = resolve })
      try {
        if (!ac.signal.aborted) {
          // Read history at dispatch so the preceding answer is complete. Skip partial and later turns.
          const done = all.slice(0, all.indexOf(turn)).filter(t => t.status === 'done' && t.answer)
          const history = done.map(t => ({ question: t.question, answer: t.answer }))
          const stopped = new Promise<void>(resolve => ac.signal.addEventListener('abort', () => resolve(), { once: true }))
          const job = single ? askOne(single, history) : p.queue.enqueue(stop => askAcross(stop, history, done.at(-1)), 'chat')
          await Promise.race([job, stopped])
        }
        const answer = withoutPreamble((completed ?? written).trim())
        turn.answer = single ? answer : (beta ? tidyAgentCitations : tidyCitations)(answer, turn.sources)
        if (ac.signal.aborted && previous?.answer) {
          const index = all.indexOf(turn)
          turn = { ...previous }; all[index] = turn
        }
        turn.status = ac.signal.aborted ? 'stopped' : 'done'
        turn.step = undefined
        if (!(ac.signal.aborted && previous?.answer)) settleActivity()
        const cited = new Set(citedIn(turn.answer))
        p.library.setTurn(turn.id, turn.answer, turn.status === 'stopped', turn.sources.filter((s) => cited.has(s.n)), turn.steps, turn.askBeta)
      } catch (e) {
        console.error('answering a question across meetings failed', e)
        // another AI for notes says why in plain words; never saved, so a retry starts clean
        const error = e instanceof NotesAiError ? e.message : undefined
        if (!beta) { turn.status = 'failed'; if (error) turn.error = error; p.library.deleteTurn(turn.id) }
        else {
          // A failed regeneration must not destroy the answer it was replacing.
          const index = all.indexOf(turn)
          turn = previous ? { ...previous } : { ...turn, answer: '', sources: [] }
          all[index] = turn
          turn.status = 'failed'; turn.step = undefined
          if (error) turn.error = error
          if (!previous) settleActivity()
          if (!previous?.answer) p.library.setTurn(turn.id, '', true, [], turn.steps, turn.askBeta)
        }
      } finally {
        console.info(`ASK tools offered=${[...usage.offered].join(',') || 'none'} called=${[...usage.called].join(',') || 'none'}`)
        delete turn.startedAt
        o.signal?.removeEventListener('abort', abort)
        if (!ac.signal.aborted) o.onText?.(turn.answer)
        over = true
        if (timer) clearTimeout(timer)
        requests.shift()
        if (requests.length) requests[0].start?.()
        else if (running.get(cid) === requests) running.delete(cid)
        if (open.get(cid) === all) push(cid)
      }
    })()
    return { id: cid, done: finished }
  }

  const recover = () => {
    for (const turn of p.library.waitingTurns()) if (!running.has(turn.conversationId)) void ask(turn.conversationId, turn.question, {}, turn.id).done
  }
  const api = {
    list,
    view,
    ask: (id: string | null, raw: string, o: AskOptions = {}) => ask(id, raw, o),
    decideAction(id: string, turnId: number, approve: boolean) {
      const turn = turns(id).find(t => t.id === turnId)
      const step = turn && actionStep(turn)
      const change = step?.action
      if (!turn || change?.kind !== 'move' || !step?.call?.needsApproval || step.call.status !== 'pending' || change.moveId) return false
      const next: AgentStep = { ...step, call: { ...step.call, status: approve ? 'done' : 'dismissed' } }
      const saved = p.store.writeAtomically(() => {
        if (approve) {
          if (!approvedMoveTarget(p.store, change.meetingId, change.folderId, change.folderName)) return false
          const moveId = randomUUID()
          const pending = p.store.folderSuggestion(change.meetingId).state === 'pending'
          p.store.addToFolder(change.folderId, change.meetingId, moveId)
          next.action = { ...change, moveId, ...(pending ? { suggestion: 'pending' as const } : {}) }
        }
        p.library.saveAction(turnId, turn.steps!.map(s => s === step ? next : s))
        return true
      })
      if (!saved) return false
      Object.assign(step, next)
      push(id)
      if (approve) p.foldersChanged?.()
      return true
    },
    undoAction(id: string, turnId: number) {
      const turn = turns(id).find(t => t.id === turnId)
      if (!turn || !canUndo(turn)) { push(id); return false }
      const step = actionStep(turn)!, change = step.action!
      const undone = { ...change, undone: true }
      const save = () => p.library.saveAction(turnId, turn.steps!.map(s => s === step ? { ...s, action: undone } : s))
      if (change.kind === 'move') {
        p.store.writeAtomically(() => {
          p.store.removeFromFolder(change.folderId, change.meetingId)
          // the move settled a pending folder suggestion (store.addToFolder): it is offered again
          if (change.suggestion === 'pending') p.store.reopenFolderSuggestion(change.meetingId)
          save()
        })
      } else restoreMeetingTitle(change.meetingId, change.before, save)
      step.action = undone
      if (change.kind === 'move') p.foldersChanged?.()
      push(id); p.sendList(list())
      return true
    },
    regenerate(id: string, turnId: number) {
      if (!p.betaEnabled?.()) throw new Error('Ask beta is off')
      const turn = turns(id).find(t => t.id === turnId)
      if (!turn) throw new Error('Turn not found')
      return ask(id, turn.question, {}, turnId)
    },
    context(id: string, chips: import('../../shared/askContext').ContextChip[]) {
      if (running.has(id)) throw new Error('Wait for the current answer before changing context')
      p.library.setContext(id, chips); push(id); p.sendList(list())
    },
    removeContext(id: string, chip: import('../../shared/askContext').ContextChip) {
      if (running.has(id)) throw new Error('Wait for the current answer before changing context')
      p.library.removeContext(id, chip); push(id); p.sendList(list())
    },
    draft(id: string, text: string) { p.library.setDraft(id, text) },
    /**
     * A conversation about exactly one meeting opened (or its question box got focus): the meeting is read into the
     * model now, so the question only reads itself. Not while the model is missing or a recording needs the room;
     * once per meeting in WARM_AGAIN_MS (repeated opens); a meeting already read costs only a check (preload skips it).
     */
    warm(id: string) {
      const c = p.library.conversation(id)
      if (p.betaEnabled?.() && p.agentEnabled?.()) return
      if (!c || p.waitsForModel() || p.waitsForMeeting() || p.warmAllowed?.() === false) return
      const single = singleOf(attachContext(c.chips, c.draftChips))
      if (!single || p.store.meeting(single)?.transcriptionDeferred || now() - (warmed.get(single) ?? -Infinity) < WARM_AGAIN_MS) return
      warmed.set(single, now())
      void warmMeeting(p, single).catch((e) => console.error('reading a meeting in ahead failed', e))
    },
    forgetMeeting(id: string) {
      for (const requests of running.values()) for (const request of requests) if (request.scope?.includes(id)) request.ac.abort()
    },
    stop(id: string, nextTurnId?: number) {
      const requests = running.get(id)
      if (!requests) return
      // A late click on a queued question must never interrupt its own answer.
      if (nextTurnId !== undefined && (requests[1]?.turn.id !== nextTurnId || requests[0].turn.status !== 'answering')) return
      requests[0].ac.abort()
    },
    rename(id: string, raw: string) {
      const title = raw.replace(/\s+/g, ' ').trim().slice(0, 200)
      if (!title || !p.library.conversation(id)) return
      p.library.renameConversation(id, title)
      p.sendList(list()); push(id)
    },
    remove(id: string) {
      for (const request of running.get(id) ?? []) request.ac.abort()
      running.delete(id); open.delete(id)
      p.library.deleteConversation(id)
      p.sendList(list())
    },
    /**
     * One question from another app (MCP): answered the same way, then the conversation goes, so Ask's list keeps
     * only the person's own. It never waits for a download or a recording to end: it says so instead. A long answer
     * is stopped after timeoutMs, with what was written.
     */
    async askOnce(question: string, chips: import('../../shared/askContext').ContextChip[], o: { timeoutMs?: number; onText?: (text: string) => void; signal?: AbortSignal } = {}):
      Promise<{ unavailable: 'model' | 'recording' } | { answer: string; sources: LibrarySource[]; stopped?: true }> {
      if (p.waitsForModel()) return { unavailable: 'model' }
      if (p.waitsForMeeting() || waitsForTranscript(chips)) return { unavailable: 'recording' }
      const cid = p.library.current(chips, true)
      let timer: NodeJS.Timeout | undefined
      try {
        const { done } = ask(cid, question, { onText: o.onText, signal: o.signal })
        const timeout = o.timeoutMs ?? 120_000
        if (Number.isFinite(timeout)) timer = setTimeout(() => { running.get(cid)?.[0].ac.abort() }, timeout)
        await done
        clearTimeout(timer)
        const turn = turns(cid).at(-1)
        if (!turn || turn.status === 'failed') throw new Error('The answer failed')
        const cited = new Set(citedIn(turn.answer))
        return { answer: turn.answer, sources: turn.sources.filter((s) => cited.has(s.n)), ...(turn.status === 'stopped' ? { stopped: true as const } : {}) }
      } finally { clearTimeout(timer); api.remove(cid) }
    },
    /** Imports may bring waiting questions too; open conversations hear when the model arrives. */
    refresh() { recover(); for (const id of open.keys()) push(id) },
  }
  recover()
  return api
}
export type Conversations = ReturnType<typeof hookConversations>
