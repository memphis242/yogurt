export class CliError extends Error {
  constructor(message: string, readonly status = 1) { super(message) }
}
export function libraryError(error: unknown): CliError {
  if (error instanceof CliError) return error
  const message = error instanceof Error ? error.message : String(error)
  if (/no such (column|table)|has no column/i.test(message)) return new CliError('This library needs updating. Open it in the desktop app once, then try again.')
  return new CliError(`Cannot read the library: ${message}. Check its permissions and whether another program has locked it.`)
}
