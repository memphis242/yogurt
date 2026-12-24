import { builtinModules, createRequire } from 'node:module'
import { resolve } from 'node:path'
import { defineConfig } from 'vite'

export default defineConfig({
  define: { __YOGURT_CHECKOUT_LAUNCH__: JSON.stringify({ program: createRequire(import.meta.url)('electron'), args: [resolve('out/main/index.js')] }) },
  plugins: [{
    name: 'cli-native-engine', enforce: 'pre',
    transform(code, id) {
      if (!id.includes('/src/engine/')) return
      return code.replace(/from 'node-llama-cpp'/g, `from ${JSON.stringify(resolve('src/cli/llama.ts'))}`)
    },
  }],
  resolve: { alias: { electron: resolve('src/cli/electron.ts') } },
  build: {
    target: 'node24', ssr: true, outDir: 'out/cli', emptyOutDir: true, minify: false,
    rollupOptions: { input: resolve('src/cli/main.ts'), external: [...builtinModules, ...builtinModules.map(name => `node:${name}`), 'node-llama-cpp'], output: { format: 'es', entryFileNames: 'yogurt.mjs', inlineDynamicImports: true } },
  },
  ssr: { noExternal: true },
})
