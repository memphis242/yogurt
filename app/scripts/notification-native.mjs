// Node-API keeps this small in-process bridge independent of Electron's Node version.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'darwin') process.exit(0)
const app = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const source = join(app, 'native/yogurt-notifications/main.m')
const output = join(app, 'resources/bin/yogurt-notifications.node')
const stamp = join(app, 'native/.notification-headers/build.sha256')
const hash = createHash('sha256').update(readFileSync(source)).update(readFileSync(fileURLToPath(import.meta.url))).digest('hex')
if (existsSync(output) && existsSync(stamp) && readFileSync(stamp, 'utf8') === hash) process.exit(0)
const version = '24.15.0'
let headers = join(homedir(), `Library/Caches/node-gyp/${version}/include/node`)
if (!existsSync(join(headers, 'node_api.h'))) {
  headers = join(app, 'native/.notification-headers')
  mkdirSync(headers, { recursive: true })
  for (const name of ['node_api.h', 'node_api_types.h', 'js_native_api.h', 'js_native_api_types.h']) {
    const response = await fetch(`https://raw.githubusercontent.com/nodejs/node/v${version}/src/${name}`)
    if (!response.ok) throw Error(`Could not fetch Node-API header ${name}`)
    writeFileSync(join(headers, name), await response.text())
  }
}
mkdirSync(dirname(output), { recursive: true })
const result = spawnSync('xcrun', ['clang', '-O2', '-fobjc-arc', '-fblocks', '-DNAPI_VERSION=8', '-arch', 'arm64', '-mmacosx-version-min=14.4',
  '-bundle', '-undefined', 'dynamic_lookup', '-I', headers, '-framework', 'Foundation', '-framework', 'UserNotifications', '-framework', 'AppKit', source, '-o', output], { stdio: 'inherit' })
if (result.error) throw result.error
if (result.status !== 0) process.exit(result.status ?? 1)
// The stamp belongs outside resources/bin so signing never treats it as a native binary.
mkdirSync(dirname(stamp), { recursive: true })
writeFileSync(stamp, hash)
console.log('built yogurt-notifications.node')
