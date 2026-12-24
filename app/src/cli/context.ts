import { join } from 'node:path'
import { loadSettings } from '../main/settings'
import { Library } from '../main/library/store'
import type { Store } from '../main/store'
import type { Options } from './args'
import { wrap } from './format'

export type Context = {
  store: Store; library: Library; profile: string; models: string; myName: string
  out: (text: string) => void; err: (text: string) => void; now: () => number; width: number; color: boolean; json: boolean; tty: boolean
  signal?: AbortSignal
}
export function createContext(store: Store, profile: string, models: string, options: Options): Context {
  const settings = loadSettings(join(profile, 'settings.json'))
  return { store, library: new Library(store.db), profile, models, myName: typeof settings?.myName === 'string' ? settings.myName : '', out: s => { process.stdout.write(s) }, err: s => { process.stderr.write(s) }, now: Date.now, width: Math.max(10, Math.min(process.stdout.columns || 80, 100)), color: !!process.stdout.isTTY && process.env.NO_COLOR === undefined && !options['no-color'] && !options.json, json: !!options.json, tty: !!process.stderr.isTTY }
}
export const output = (ctx: Context, data: unknown, human: string) => ctx.out(ctx.json ? JSON.stringify(data) + '\n' : wrap(human, ctx.width).trimEnd() + '\n')
