/** Returns a runner that executes async tasks one at a time, in call order. */
export function serial() {
  let tail: Promise<unknown> = Promise.resolve()
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn)
    tail = run.catch(() => {})
    return run
  }
}

/**
 * Like serial(), except that a task given first: true runs before the tasks still waiting (after the one running and any
 * other first ones already waiting), so a search is not held up by a line of index batches.
 */
export function prioritized() {
  const waiting: Array<{ first: boolean; go: () => void }> = []
  let busy = false
  const next = () => {
    const w = waiting.shift()
    if (w) w.go(); else busy = false
  }
  return <T>(fn: () => Promise<T>, first = false): Promise<T> => new Promise<T>((resolve, reject) => {
    const go = () => { void Promise.resolve().then(fn).then(resolve, reject).finally(next) }
    if (!busy) { busy = true; go(); return }
    const at = first ? waiting.findIndex((w) => !w.first) : -1
    waiting.splice(at < 0 ? waiting.length : at, 0, { first, go })
  })
}
