// pnpm dev: electron-vite's dev server and Electron, after the checks that otherwise end in an unclear crash.
// - Electron's own download is there: a skipped postinstall leaves only "Error: Electron uninstall".
// - Linux on Wayland: Electron starts on X11 straight away, like the AppImage's launcher (build/linux-launcher.sh).
//   The app's own relaunch (src/main/display.ts) ends the first Electron, and electron-vite stops the dev server with it.
// - Linux where unprivileged user namespaces are off (Ubuntu 24.04): Electron's chrome-sandbox has to be root's with
//   mode 4755, and the folder can't have a space in its path (Chromium splits the helper's command at spaces).
// - The native helpers (pnpm -C app native) are built: without them setup ends in "whisper-server could not start".
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** the switches Electron starts with: X11 through XWayland on a Wayland desktop, unless a switch was given by hand */
export function electronArgs(platform, env, args) {
  if (platform !== 'linux' || env.YOGURT_FAKE === '1') return args
  if (!env.WAYLAND_DISPLAY || !env.DISPLAY || args.some((a) => a.startsWith('--ozone-platform'))) return args
  return ['--ozone-platform=x11', ...args]
}

/**
 * pnpm dev:real: the real recorder and models, in a profile of its own, never the one an installed Yogurt has.
 * On a Mac Electron is opened the way Finder opens it (scripts/dev-real.sh, run in Electron's place), so the
 * microphone and the computer's sound are asked for, and allowed, in Electron's name and not the terminal's.
 */
export function realRun({ env, home, electronDir, scripts }) {
  return {
    // real, even from a terminal that is set up for test mode
    YOGURT_FAKE: '',
    YOGURT_USER_DATA: env.YOGURT_USER_DATA || join(home, 'Library', 'Application Support', 'Yogurt Dev'),
    YOGURT_DEV_ELECTRON: join(electronDir, 'dist', 'Electron.app'),
    ELECTRON_EXEC_PATH: join(scripts, 'dev-real.sh'),
  }
}

/** what stops Chromium's setuid sandbox from starting, each with its fix; empty when it will start */
export function sandboxProblems({ platform, env, usernsRestricted, sandbox, electronDir }) {
  if (platform !== 'linux' || !usernsRestricted || env.ELECTRON_DISABLE_SANDBOX) return []
  const problems = []
  if (sandbox && !(sandbox.uid === 0 && (sandbox.mode & 0o7777) === 0o4755)) {
    const file = join(electronDir, 'dist', 'chrome-sandbox')
    problems.push(`Electron's sandbox helper must be owned by root with mode 4755 (again after each reinstall of node_modules):\n  sudo chown root:root "${file}"\n  sudo chmod 4755 "${file}"`)
  }
  if (electronDir.includes(' ')) problems.push(`Electron's sandbox can't start from a folder with a space in its path:\n  ${electronDir}\nMove the repository to a path without spaces.`)
  return problems
}

/** the helpers a real (not fake) run starts from resources/bin; fake mode stands in for all of them */
export function missingHelpers({ platform, env, exists, bin }) {
  if (env.YOGURT_FAKE === '1') return []
  const exe = (name) => (platform === 'win32' ? `${name}.exe` : name)
  const names = platform === 'darwin' ? ['whisper-server'] : ['whisper-server', 'yogurt-audio', 'yogurt-system']
  return names.map((name) => join(bin, exe(name))).filter((file) => !exists(file))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const scripts = dirname(fileURLToPath(import.meta.url))
  const app = join(scripts, '..')
  const resolve = createRequire(join(app, 'package.json')).resolve
  const electronDir = dirname(resolve('electron/package.json'))
  const real = process.argv.includes('--real')
  if (real && process.platform !== 'darwin') {
    console.error('pnpm dev:real is for a Mac. Elsewhere a profile of its own does it: YOGURT_USER_DATA=<a folder> pnpm dev')
    process.exit(1)
  }
  const env = real ? { ...process.env, ...realRun({ env: process.env, home: homedir(), electronDir, scripts }) } : process.env
  const run = (cmd, args) => spawnSync(cmd, args, { cwd: app, stdio: 'inherit', env }).status ?? 1

  if (!existsSync(join(electronDir, 'path.txt'))) {
    console.log("Electron's download is missing: fetching it")
    if (run(process.execPath, [join(electronDir, 'install.js')]) !== 0) process.exit(1)
  }

  let usernsRestricted = false
  try { usernsRestricted = readFileSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').trim() === '1' } catch {}
  const sandboxFile = join(electronDir, 'dist', 'chrome-sandbox')
  const sandbox = existsSync(sandboxFile) ? statSync(sandboxFile) : null
  const problems = sandboxProblems({ platform: process.platform, env: process.env, usernsRestricted, sandbox, electronDir })
  if (problems.length) {
    console.error(`${problems.join('\n\n')}\n\nOr skip Electron's sandbox for this run: ELECTRON_DISABLE_SANDBOX=1 pnpm dev`)
    process.exit(1)
  }

  const preview = process.argv.some((a) => a === '--preview' || a === '--first-run-preview')
  const missing = real || preview ? [] : missingHelpers({ platform: process.platform, env, exists: existsSync, bin: join(app, 'resources', 'bin') })
  if (missing.length) {
    console.error(`The native helpers are not built; setup can't transcribe without them. Missing:\n  ${missing.join('\n  ')}\n\nBuild them (first time, and after they change):\n  pnpm -C app native\nOr run without them, with a fake transcriber and notes model:\n  YOGURT_FAKE=1 pnpm dev`)
    process.exit(1)
  }

  if (real) {
    // the recorder and the transcriber, built when they are missing or older than their source
    if (run(process.execPath, [join(scripts, 'native.mjs')]) !== 0) process.exit(1)
    console.log(`Profile: ${env.YOGURT_USER_DATA}\nWhat Electron prints: ${join(env.YOGURT_USER_DATA, 'logs', 'main.log')}`)
  }
  const args = electronArgs(process.platform, process.env, process.argv.slice(2).filter((a) => a !== '--real'))
  const electronVite = join(dirname(resolve('electron-vite/package.json')), 'bin', 'electron-vite.js')
  process.exit(run(process.execPath, [electronVite, 'dev', ...(args.length ? ['--', ...args] : [])]))
}
