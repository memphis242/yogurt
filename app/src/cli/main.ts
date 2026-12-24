import { run } from './run'
import { CliError } from './errors'
import { argumentsOf, usageError } from './args'

const abort = new AbortController()
process.once('SIGINT', () => abort.abort())
for (const stream of [process.stdout, process.stderr]) stream.on('error', error => {
  if ((error as NodeJS.ErrnoException).code === 'EPIPE') process.exit(0)
  process.exitCode = 1
})
try { await run(process.argv.slice(2), abort.signal) }
catch (error) {
  const status = error instanceof CliError ? error.status : 1
  if (status === 2 && error instanceof CliError && !error.message.includes('Usage:')) usageError(error, argumentsOf(process.argv.slice(2)).command)
  process.stderr.write(`${(error as Error).message}\n`)
  process.exitCode = status
}
