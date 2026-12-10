// Compile src/ into dist/cli.js for npm: Node refuses to strip types from files inside node_modules.
// Dependencies stay external (installed by npm); the checkout itself keeps running src/*.ts directly.
import { rmSync } from 'node:fs'
import { build } from 'esbuild'

rmSync('dist', { recursive: true, force: true })
await build({
  entryPoints: ['src/cli.ts'],
  outfile: 'dist/cli.js',
  bundle: true,
  packages: 'external',
  platform: 'node',
  format: 'esm',
  target: 'node22.12',
  logLevel: 'info',
})
