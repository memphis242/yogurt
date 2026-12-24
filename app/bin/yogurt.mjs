#!/usr/bin/env node
import { existsSync } from 'node:fs'

if (Number(process.versions.node.split('.')[0]) < 24) {
  console.error('Yogurt needs Node 24 or later. Install Node 24 and try again.')
  process.exitCode = 1
} else {
  const bundle = new URL('../out/cli/yogurt.mjs', import.meta.url)
  if (!existsSync(bundle)) {
    console.error('Build the Yogurt command first: pnpm -C app cli:build')
    process.exitCode = 1
  } else await import(bundle.href)
}
