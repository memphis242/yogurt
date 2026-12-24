/** Shared modules can describe desktop paths without starting Electron. */
const unavailable = () => { throw new Error('This desktop function is unavailable in the command line program') }
export const app = { getPath: unavailable }
export default { app }
