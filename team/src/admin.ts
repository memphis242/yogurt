// Who is in the team: `node src/admin.ts add "Name"`, `remove "Name"`, `list`. TEAM_DATA as for the server; it can
// run while the server does.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createTeamServer } from './server.ts'

const [command, name] = process.argv.slice(2)
const dir = process.env.TEAM_DATA ?? 'data'
mkdirSync(dir, { recursive: true, mode: 0o700 })
const team = createTeamServer({ file: join(dir, 'team.db') })
try {
  if (command === 'add' && name) {
    const key = team.addMember(name)
    console.log(`${name.trim()} is in the team. Their access key, shown only now:\n\n  ${key}\n\nThey paste it into Yogurt's Settings → Team.`)
  } else if (command === 'remove' && name) {
    console.log(team.removeMember(name) ? `${name.trim()}'s key no longer works. What they shared stays.` : `There is no member named ${name.trim()}.`)
  } else if (command === 'list') {
    const all = team.members()
    console.log(all.length ? all.map((m) => `${m.name}  (since ${new Date(m.createdAt).toISOString().slice(0, 10)})`).join('\n') : 'No members yet.')
  } else {
    console.error('Usage: node src/admin.ts add "Name" | remove "Name" | list')
    process.exitCode = 1
  }
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e))
  process.exitCode = 1
} finally { team.close() }
