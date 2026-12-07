import { link, lstat, mkdir, readdir, realpath, unlink, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { MAX_REFERENCE_BYTES, nextImageNumber, OUTPUT_DIR, sniffImageMedia } from './logic.js'

async function store() {
  const chunks = []
  let size = 0
  for await (const chunk of process.stdin) {
    size += chunk.length
    if (size > MAX_REFERENCE_BYTES) throw new Error('Image exceeds the 20 MiB limit')
    chunks.push(chunk)
  }
  if (!size) throw new Error('Image data is empty')
  const bytes = Buffer.concat(chunks, size)
  const { extension } = sniffImageMedia(bytes)

  const cwd = process.cwd()
  const dir = join(cwd, OUTPUT_DIR)
  await mkdir(OUTPUT_DIR, { mode: 0o700 }).catch(error => {
    if (error.code !== 'EEXIST') throw error
  })
  if (!(await lstat(OUTPUT_DIR)).isDirectory() || await realpath(OUTPUT_DIR) !== dir) {
    throw new Error('images/ must be a physical workspace directory')
  }
  // Anchor subsequent operations to the opened directory, so replacing its path cannot redirect them.
  process.chdir(OUTPUT_DIR)
  if (process.cwd() !== dir) throw new Error('images/ must be a physical workspace directory')
  let n = nextImageNumber(await readdir('.'))
  const temp = `.image-${randomUUID()}.tmp`
  let staged = false
  try {
    await writeFile(temp, bytes, { flag: 'wx', mode: 0o600 })
    staged = true
    while (Number.isSafeInteger(n)) {
      const filename = `${n}.${extension}`
      try {
        await link(temp, filename)
        return `${OUTPUT_DIR}/${filename}`
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
        n += 1
      }
    }
    throw new Error('Image numbering limit reached')
  } finally {
    if (staged) await unlink(temp).catch(() => {})
  }
}

try {
  process.stdout.write(await store())
} catch (error) {
  process.stderr.write(error.message)
  process.exitCode = 1
}
