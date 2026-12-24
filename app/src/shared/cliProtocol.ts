import type { TranscriptionState } from './transcription'

/**
 * What the `yogurt` command (src/cli) and a running Yogurt (src/main/cli) say to each other.
 *
 * The command reads the library by itself (the database, read only), so listing, reading and searching work whether
 * Yogurt is open or not. What needs a model or changes a meeting (transcribing again, writing a summary again, Ask)
 * is done by the running Yogurt, which alone loads models and writes to the library: the command asks it here.
 *
 * Transport: a Unix socket in the profile folder that only this person can open (a named pipe on Windows, its name
 * written to a file in the profile folder), one JSON message a line. The command sends a CliRequest; Yogurt answers
 * with any number of CliEventMessage lines for that id, then one CliResultMessage or CliErrorMessage. Closing the
 * connection stops what only the command was waiting for (an answer being written); a job in Yogurt's own queue
 * (a transcript, a summary) goes on.
 *
 * Text here is read in a terminal, in English, like what the MCP server says to other apps: it is not translated.
 */

/** raised when a message changes shape: the command and Yogurt must agree on it */
export const CLI_PROTOCOL = 1
/** the socket's file in the profile folder (Mac, Linux) */
export const CLI_SOCKET = 'cli.sock'
/** Windows: the file in the profile folder that holds the pipe's name */
export const CLI_PIPE_FILE = 'cli.pipe'

/** a speech model a meeting can be transcribed again with */
export type SpeechModelInfo = {
  /** what --model takes: the catalog's id, or `file:<name>` for a model file put in the models folder by hand */
  id: string
  name: string
  engine: 'whisper' | 'parakeet'
  /** its file is on this computer, whole and checked */
  installed: boolean
  /** its size; what choosing it downloads first when it is not installed */
  bytes: number
  /** this computer transcribes with it by itself (known only from a running Yogurt) */
  default?: true
  /** not from the catalog: a file found in the models folder */
  custom?: true
  /** why it can't be used on this computer, in plain words (no parakeet-server in this build, …) */
  unavailable?: string
}

/** who can write a summary: a notes model on this computer, or another AI set up on it */
export type NotesModelInfo = {
  /**
   * what --model takes: `local:<catalog id or file name>`, `claude`, `codex`, `ollama:<model>`, `lmstudio:<model>`.
   * A model server chosen in Settings is listed as `server` only when it is the default: it is not offered per run.
   */
  spec: string
  name: string
  kind: 'local' | 'claude' | 'codex' | 'ollama' | 'lmstudio' | 'server'
  /** a local model's file is on this computer; another AI was found here */
  installed: boolean
  bytes?: number
  /** summaries are written with it unless another is asked for (known only from a running Yogurt) */
  default?: true
  /** meeting text leaves this computer when it writes (Claude, Codex) */
  remote?: true
}

export type CliActivity = { id: string; transcription?: { state: TranscriptionState; ms: number | null; ofMs: number; model: string | null }; summary?: { state: 'waiting' | 'loading' | 'writing' } }

export type CliModels = { speech: SpeechModelInfo[]; notes: NotesModelInfo[] }

/** a source of an answer: the meeting, and the moment in its recording when it is a piece of the transcript */
export type CliSource = { n: number; meetingId: string; title: string; startedAt: number; atMs: number | null }

/** each method: what it takes, what it gives at the end, and what it says meanwhile */
export type CliMethods = {
  /** first on every connection; quiet: serves only commands and AI apps, then stops itself when idle */
  hello: { params: { protocol: number }; result: { protocol: number; version: string; pid: number; quiet?: boolean }; event: never }
  /** only meetings with transcription or summary work going on */
  activity: { params: Record<string, never>; result: { meetings: CliActivity[] }; event: never }
  /** the models this computer has or can get, with which ones it uses by itself */
  models: { params: Record<string, never>; result: CliModels; event: never }
  /**
   * Transcribe a meeting again from its saved recording. model: a SpeechModelInfo id (this computer's own choice when
   * left out); language: a language code, or 'auto' (the meeting's own when left out). wait: answer when it is done
   * (or stopped, or failed) rather than once it is queued.
   */
  retranscribe: {
    params: { id: string; model?: string; language?: string; wait: boolean }
    result: { state: 'queued' | 'done' | 'stopped' | 'error'; model: string; lines?: number }
    event:
      | { type: 'download'; model: string; fraction: number }
      | { type: 'state'; state: TranscriptionState }
      | { type: 'progress'; ms: number; ofMs: number }
  }
  /**
   * Write a meeting's summary again. model: a NotesModelInfo spec (the model summaries are written with when left
   * out); instruction: what to do differently this time. wait: answer when it is written.
   * A text event carries the summary as written so far, whole each time.
   */
  summarize: {
    params: { id: string; model?: string; instruction?: string; wait: boolean }
    result: { state: 'queued' | 'done' | 'stopped' | 'error'; model: string; summary?: string }
    event: { type: 'state'; state: 'waiting' | 'loading' | 'writing' } | { type: 'text'; text: string }
  }
  /** an answer from the meetings, written by the notes model, with its sources. folder: its id; meetings: their ids */
  ask: {
    params: { question: string; folder?: string; meetings?: string[] }
    result: { answer: string; sources: CliSource[]; stopped?: true }
    event: { type: 'token'; text: string }
  }
}
export type CliMethod = keyof CliMethods

/**
 * Why a request failed, for the command's exit status and its words:
 * - bad-request: a parameter is missing or wrong; protocol: the two sides speak different versions;
 * - not-found: no such meeting, folder or model; busy: the meeting is being recorded, transcribed or written now;
 * - unavailable: it can't be done here and now (no saved recording, no model yet, Parakeet doesn't read the language);
 * - failed: it was tried and went wrong; stopped: someone stopped it.
 */
export type CliErrorCode = 'bad-request' | 'unknown-method' | 'protocol' | 'not-found' | 'busy' | 'unavailable' | 'failed' | 'stopped'

export type CliRequest<M extends CliMethod = CliMethod> = { [K in M]: { id: number; method: K; params: CliMethods[K]['params'] } }[M]
export type CliEventMessage<M extends CliMethod = CliMethod> = { id: number; event: CliMethods[M]['event'] }
export type CliResultMessage<M extends CliMethod = CliMethod> = { id: number; result: CliMethods[M]['result'] }
export type CliErrorMessage = { id: number | null; error: { code: CliErrorCode; message: string } }
export type CliMessage = CliEventMessage | CliResultMessage | CliErrorMessage

/** no message is ever this long: a line that grows past it is cut off rather than held in memory */
export const CLI_MAX_LINE = 1024 * 1024
