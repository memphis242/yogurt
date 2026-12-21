// The team server: `node src/main.ts` (Node 24). Settings, all optional:
//   TEAM_HOST  the address to listen on. Default 127.0.0.1: set it to this machine's address inside the VPN
//              (its WireGuard or Tailscale address), never 0.0.0.0 on a machine the internet can reach.
//   TEAM_PORT  default 3200
//   TEAM_DATA  the folder for team.db, default ./data
import { createServer } from 'node:http'
import { chmodSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createTeamServer } from './server.ts'

const env = process.env
const dir = env.TEAM_DATA ?? 'data'
mkdirSync(dir, { recursive: true, mode: 0o700 })
// the database holds the team's notes in the clear: only this user reads it
chmodSync(dir, 0o700)
const team = createTeamServer({ file: join(dir, 'team.db'), log: (line) => console.log(new Date().toISOString(), line) })
const host = env.TEAM_HOST ?? '127.0.0.1', port = Number(env.TEAM_PORT ?? 3200)
if (!Number.isInteger(port) || port < 1 || port > 65535) { console.error(`TEAM_PORT is not a port: ${env.TEAM_PORT}`); process.exit(1) }
if (host === '0.0.0.0' || host === '::') console.warn('Listening on every address. The team server has no encryption of its own: keep it inside the VPN.')
const server = createServer((req, res) => team.handle(req, res))
server.on('error', (e) => { console.error(`The team server could not listen on ${host}:${port}: ${e.message}`); process.exit(1) })
server.listen(port, host, () => {
  console.log(`team server on http://${host}:${port}`)
  if (!team.members().length) console.log('No members yet. Add one with: node src/admin.ts add "Their name"')
})
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { server.close(); server.closeAllConnections(); team.close(); process.exit(0) })
