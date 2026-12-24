/** Files shared by the desktop app and its terminal command, in the profile folder. */
export const APP_LAUNCH_FILE = 'cli-launch.json'
export const WINDOWLESS_MARKER = 'cli-windowless.json'
export const HEADLESS_ARG = '--ozone-platform=headless'
export type AppLaunch = { program: string; args: string[] }
