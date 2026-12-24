import { argumentsOf, help } from './args'
import { appCommand, statusCommand } from './appCommands'
import { startAndConnect } from './appStart'
import { createContext } from './context'
import { CliError, libraryError } from './errors'
import { openLibrary, resolveModels, resolveProfile } from './profile'
import { meetingActivity } from './activity'
import { readCommand } from './read'
import { searchCommand } from './search'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { version } from '../../package.json'

export async function run(argv: string[], signal?: AbortSignal): Promise<void> {
  const parsed = argumentsOf(argv)
  if (parsed.options.version) { process.stdout.write(parsed.options.json ? JSON.stringify({ version }) + '\n' : version + '\n'); return }
  if (parsed.command === 'help' || parsed.options.help) {
    const text = help(parsed.command === 'help' ? parsed.args[0] : parsed.command)
    process.stdout.write(parsed.options.json ? JSON.stringify({ help: text }) + '\n' : text)
    return
  }
  const profile = resolveProfile(typeof parsed.options.profile === 'string' ? parsed.options.profile : undefined)
  if (parsed.command === 'status' && !existsSync(join(profile, 'yogurt.db'))) {
    process.stdout.write(parsed.options.json ? JSON.stringify({ profile, library: null, meetings: 0, desktop: { running: false, quiet: false } }) + '\n' : `Profile: ${profile}\nLibrary: none\nYogurt: not running; job commands start it automatically\n`)
    return
  }
  if (['models', 'retranscribe', 'summarize', 'ask'].includes(parsed.command) && !existsSync(join(profile, 'yogurt.db'))) {
    const client = await startAndConnect({ profile, signal, notice: text => { process.stderr.write(text) } })
    client.close()
  }
  const store = openLibrary(profile)
  const ctx = createContext(store, profile, resolveModels(profile), parsed.options)
  ctx.signal = signal
  try {
    switch (parsed.command) {
      case 'search': await searchCommand(ctx, parsed.args.join(' '), parsed.options); break
      case 'status': await statusCommand(ctx); break
      case 'models': case 'retranscribe': case 'summarize': case 'ask': await appCommand(ctx, parsed); break
      default: readCommand(ctx, parsed, ['meetings', 'show'].includes(parsed.command) ? await meetingActivity(ctx) : undefined)
    }
  } catch (error) { throw error instanceof CliError ? error : libraryError(error) }
  finally { store.close() }
}
