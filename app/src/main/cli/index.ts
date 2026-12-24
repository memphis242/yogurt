import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { CLI_PIPE_FILE, CLI_SOCKET } from '../../shared/cliProtocol'
import { writeWhole } from '../mcp/paths'
import { serveCli, type CliApp } from './server'

export async function hookCli(o: { profile: string; primary: boolean; version: string; app: CliApp; quiet?: () => boolean; clients?: (n: number) => void; stopping?: () => boolean; onQuit: (close: () => void) => void }) {
  if (!o.primary) return
  const address = process.platform === 'win32' ? `\\\\.\\pipe\\yogurt-cli-${randomBytes(16).toString('hex')}` : join(o.profile, CLI_SOCKET)
  let closing = false
  let server: Awaited<ReturnType<typeof serveCli>> | undefined
  o.onQuit(() => { closing = true; void server?.close() })
  try {
    server = await serveCli(address, o.app, { version: o.version, quiet: o.quiet, clients: o.clients, stopping: o.stopping, log: error => console.error('cli: request failed', error) })
    if (closing) { await server.close(); return }
    if (process.platform === 'win32') writeWhole(join(o.profile, CLI_PIPE_FILE), address)
  } catch (error) { console.error('cli: could not open its socket', error) }
}
