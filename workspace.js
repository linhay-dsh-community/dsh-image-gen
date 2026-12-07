import { realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { isGeneratedImagePath } from './logic.js'

const worker = fileURLToPath(new URL('./write-image-worker.js', import.meta.url))

export async function workspaceDirectory(ctx, exec) {
  const session = exec.agent?.session
  const policy = ctx.sandboxPolicy.resolve({ session })
  if (!['workspace-write', 'danger-full-access'].includes(policy.mode)) {
    throw new Error(`[sandbox: file access denied under ${policy.mode} mode]`)
  }
  const cwd = session?.header.cwd
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw new Error('An image tool requires a session working directory')
  const root = await realpath(cwd)
  if (policy.mode === 'workspace-write' && root !== await realpath(policy.workspaceRoot)) {
    throw new Error('Image output directory does not match the session’s writable workspace')
  }
  if (ctx.fs.processPathFromHostPath(root) !== root) throw new Error('Image output requires a local workspace')
  return root
}

export async function prepareWorkspaceImage(ctx, exec, signal) {
  const cwd = await workspaceDirectory(ctx, exec)
  const policy = { mode: 'workspace-write', workspaceRoot: cwd }
  const original = [process.execPath, worker]
  const confined = await ctx.sandbox.confine(original, policy, signal)
  if (confined.enforcement !== 'full') throw new Error('Image output requires full workspace confinement')
  return { cwd, argv: confined.argv }
}

export async function saveWorkspaceImage(ctx, exec, signal, bytes, extension, prepared) {
  signal.throwIfAborted()
  const { cwd, argv } = prepared ?? await prepareWorkspaceImage(ctx, exec, signal)
  if (prepared && cwd !== await workspaceDirectory(ctx, exec)) {
    throw new Error('The workspace changed while the image request was running')
  }
  const child = ctx.subprocess.spawn({
    argv, cwd, signal, graceMs: 1000,
    env: { ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: undefined, NODE_COMPILE_CACHE: undefined, NODE_DISABLE_COMPILE_CACHE: '1' },
    stdio: { stdin: 'pipe', stdout: { maxBytes: 512 }, stderr: { maxBytes: 2048 } },
  })
  if (!child.stdin) child.terminate()
  const input = child.stdin ? pipeline(Readable.from([bytes]), child.stdin, { signal }) : Promise.reject(new Error('Image writer has no input pipe'))
  const [exit, written] = await Promise.allSettled([child.done, input])
  signal.throwIfAborted()
  if (exit.status === 'rejected') throw exit.reason
  if (exit.value.exitCode !== 0) {
    const detail = child.collected.stderr?.readFrom(0).text.trim()
    throw new Error(detail ? `Image writer: ${detail}` : 'Confined image writer failed')
  }
  if (written.status === 'rejected') throw written.reason
  const path = isGeneratedImagePath(child.collected.stdout?.readFrom(0).text)
  if (!path || !path.endsWith(`.${extension}`)) throw new Error('Image writer returned an invalid path')
  return path
}
