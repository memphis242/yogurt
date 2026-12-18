import type { Store } from './store'

/**
 * Scrubbing the database after a permanent delete (Store.scrub), a little later and once for many: emptying the Trash
 * deletes meetings one at a time, and each asks. A scrub that finds the log busy tries again later. Never throws:
 * a failure is logged and the next delete asks again.
 */
export function createScrubber(store: Pick<Store, 'scrub'>, o: { delayMs?: number; retryMs?: number; log?: (msg: string, e?: unknown) => void } = {}) {
  const delay = o.delayMs ?? 5_000, retry = o.retryMs ?? 60_000
  const log = o.log ?? ((msg, e) => console.warn(msg, e))
  let timer: NodeJS.Timeout | undefined
  let vacuum = false
  const run = () => {
    timer = undefined
    const full = vacuum
    vacuum = false
    try {
      const r = store.scrub({ vacuum: full })
      if (r.busy) schedule(retry)
    } catch (e) {
      log('scrubbing the database after a delete failed', e)
    }
  }
  const schedule = (ms: number) => { if (!timer) { timer = setTimeout(run, ms); timer.unref?.() } }
  return {
    /** something was deleted for good; vacuum: rewrite the file too */
    soon(o2: { vacuum?: boolean } = {}) { if (o2.vacuum) vacuum = true; schedule(delay) },
    /** at quit: a scrub that is waiting runs now */
    flush() { if (timer) { clearTimeout(timer); run(); if (timer) { clearTimeout(timer); timer = undefined } } },
    dispose() { if (timer) clearTimeout(timer); timer = undefined },
  }
}
export type Scrubber = ReturnType<typeof createScrubber>
