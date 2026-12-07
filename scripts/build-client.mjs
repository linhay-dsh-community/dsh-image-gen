import { build } from 'esbuild'
import { mkdir, writeFile } from 'node:fs/promises'

const directory = new URL('../lib/', import.meta.url)
const destination = new URL('client.js', directory)
const { outputFiles } = await build({
  entryPoints: ['src/client.js'],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  minifyWhitespace: true,
  write: false,
})
await mkdir(directory, { recursive: true })
await writeFile(destination, outputFiles[0].text.replace(/^[ \t]+$/gm, ''))
