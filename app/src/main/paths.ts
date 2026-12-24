// a default import, so plain Node (local recording checks) can load this file too
import electron from 'electron'
import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

/** One profile folder however Yogurt is started (dev, packaged): ~/Library/Application Support/Yogurt. YOGURT_USER_DATA uses a separate one (tests) */
export const userDataDir = (): string => process.env.YOGURT_USER_DATA ?? join(electron.app.getPath('appData'), 'Yogurt')

/**
 * Where the downloaded models live (5 to 12 GB): YOGURT_MODELS_DIR, else the folder the Windows installer asked for
 * (build/installer.nsh writes it to models-dir.txt, UTF-16 with a byte-order mark), else <profile>/models.
 * Settings, meetings and logs stay in the profile either way.
 */
export const modelsFolder = (): string => modelsFolderFor(userDataDir(), process.env)

/** The models folder for a profile, including the installer's saved choice. */
export const modelsFolderFor = (profile: string, environment: NodeJS.ProcessEnv): string => {
  const env = environment.YOGURT_MODELS_DIR
  if (env && isAbsolute(env)) return env
  try {
    const raw = readFileSync(join(profile, 'models-dir.txt'))
    const text = raw[0] === 0xff && raw[1] === 0xfe ? raw.subarray(2).toString('utf16le') : raw.toString('utf8')
    const chosen = text.trim()
    return chooseModelsFolder(profile, environment, chosen)
  } catch { /* no folder chosen */ }
  return chooseModelsFolder(profile, environment)
}

/** Test mode: stand-ins for everything that needs a model, the microphone or a calendar */
export const isFake = (): boolean => process.env.YOGURT_FAKE === '1'

/**
 * A preview (preview.ts): test mode beside the Yogurt that is really in use. What the two would share is left
 * alone: no shortcut is taken from it, the keychain is not asked, and nothing is uploaded.
 */
export const isPreview = (): boolean => process.env.YOGURT_PREVIEW === '1'

/** Absolute choices only: relative folders depend on how the app was launched. */
export const chooseModelsFolder = (profile: string, env: NodeJS.ProcessEnv, chosen = ''): string =>
  env.YOGURT_MODELS_DIR && isAbsolute(env.YOGURT_MODELS_DIR) ? env.YOGURT_MODELS_DIR : chosen && isAbsolute(chosen) ? chosen : join(profile, 'models')
