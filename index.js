import { readFileSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineTool, credentialRef, isCredentialRefName, AttachmentId, TypertRemoteService, SessionId } from './runtime.js'
import { IMAGE_PROVIDERS, OPENAI_QUALITIES, requestImage, resolveProviderEndpoint, selectImageProvider } from './providers.js'
import { prepareWorkspaceImage, saveWorkspaceImage } from './workspace.js'
import {
  ASPECT_RATIOS,
  DEFAULT_ASPECT_RATIO,
  DEFAULT_TIMEOUT_MS,
  MAX_REFERENCE_BYTES,
  OUTPUT_DIR,
  collectSessionImages,
  formatImageOutput,
  parseAttachmentToken,
  providerProfileFromSettings,
  sniffImageMedia,
} from './logic.js'
import { TYPERT } from './remote.js'
import { collectGeneratedImagePaths, isGeneratedImagePath, parseImagePathFromContent } from './session-images.js'

export { collectGeneratedImagePaths, isGeneratedImagePath, parseImagePathFromContent } from './session-images.js'

export const name = 'image-gen'
export const inject = ['tools', 'skills', 'fs', 'sandboxPolicy', 'sandbox', 'subprocess', 'typert']
export {
  ASPECT_RATIOS,
  DEFAULT_EDIT_MODEL,
  DEFAULT_MODEL,
  PLUGIN_ID,
  buildEditPayload,
  buildGenerationPayload,
  collectSessionImages,
  joinImagesUrl,
  nextImageNumber,
  parseAttachmentToken,
  parseImageResponse,
  providerProfileFromSettings,
  resolveImageEndpoint,
} from './logic.js'

const skillPath = fileURLToPath(new URL('./IMAGEGEN.md', import.meta.url))

function sessionCwd(exec) {
  const cwd = exec.agent?.session.header.cwd
  return typeof cwd === 'string' && cwd.trim() ? cwd : undefined
}

function resolveOptions(exec, requestedPath) {
  const cwd = sessionCwd(exec)
  return {
    ...cwd !== undefined && !isAbsolute(requestedPath) ? { cwd } : {},
    signal: exec.signal,
  }
}

async function resolveSecret(ctx, ref) {
  if (!ref || !isCredentialRefName(ref)) return undefined
  const credentials = ctx.get('credentials')
  if (credentials && typeof credentials.resolve === 'function') {
    const hit = await credentials.resolve(credentialRef(ref))
    if (typeof hit?.value === 'string' && hit.value.trim()) return hit.value.trim()
  }
  const ambient = process.env[ref]
  return typeof ambient === 'string' && ambient.trim() ? ambient.trim() : undefined
}

function currentProvider(exec) {
  const routed = exec.agent?.session.requestHeader()?.config
  return routed?.provider ?? exec.agent?.options.provider
}

function currentProfile(ctx, exec) {
  const provider = currentProvider(exec)
  if (!provider) return undefined
  const directory = ctx.get('llm')?.listConfigurableProviders()
  if (!directory?.some(entry => entry.provider === provider)) return undefined
  const settings = ctx.get('settings')?.describe({ redactSecrets: true })
  return providerProfileFromSettings(settings, provider, directory)
}

async function resolveEndpoint(ctx, exec, provider, purpose) {
  const env = process.env
  const usesOverride = env.DSH_IMAGE_GEN_BASE_URL?.trim() || env.DSH_IMAGE_GEN_API_KEY?.trim()
  const profile = provider === 'grok' && !usesOverride ? currentProfile(ctx, exec) : undefined
  const ref = provider === 'openai' ? 'OPENAI_API_KEY' : profile?.apiKeyEnv
  return resolveProviderEndpoint({ provider, env, profile, secret: await resolveSecret(ctx, ref), purpose })
}

function combinedSignal(exec, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs)
  if (!exec.signal) return timeout
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([exec.signal, timeout])
  return exec.signal
}

function renderImageValue(_args, value) {
  return [{ type: 'text', text: formatImageOutput(value) }]
}

const IMAGE_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      path: { type: 'string', required: true },
      bytes: { type: 'integer', required: true },
      mediaType: { type: 'string', required: true },
      attached: { type: 'boolean', required: true },
    },
  },
  render: renderImageValue,
}

async function readImageSessionHeader(ctx, sessionId, imagePath) {
  const id = SessionId(sessionId)
  const live = ctx.get('agents')?.get?.(id)?.session ?? ctx.get('sessions')?.get?.(id)
  if (live && collectGeneratedImagePaths(live.events).includes(imagePath)) return live.header
  const persistence = ctx.get('sessionPersistence')
  if (typeof persistence?.open === 'function') {
    const handle = await persistence.open(id, 'read')
    try {
      const { events } = await handle.read()
      if (collectGeneratedImagePaths(events).includes(imagePath)) return handle.header
    } finally {
      await handle.close()
    }
  }
  throw new Error(`Image "${imagePath}" has no successful generation or edit result in this session`)
}

class ImageGenService extends TypertRemoteService {
  constructor(ctx) {
    super(ctx, 'imageGen')
  }

  async preview(request = {}) {
    const principal = this.ctx.invocation?.peer.principal
    if (principal && principal.kind !== "owner") throw new Error("Image preview is available to the profile owner")
    const sessionId = typeof request.sessionId === 'string' ? request.sessionId.trim() : ''
    const imagePath = isGeneratedImagePath(request.path)
    if (!sessionId) throw new Error('sessionId is required')
    if (!imagePath) throw new Error('path must be a generated workspace image such as images/1.jpg')
    const header = await readImageSessionHeader(this.ctx, sessionId, imagePath)
    const cwd = typeof header?.cwd === 'string' ? header.cwd : ''
    if (!cwd) throw new Error('session has no working directory')
    const fs = this.ctx.fs
    const root = await fs.resolve(cwd)
    const dir = await fs.lstat(OUTPUT_DIR, { cwd })
    const file = await fs.lstat(imagePath, { cwd })
    if (dir?.type !== 'directory' || file?.type !== 'file') throw new Error('Generated image is missing or linked')
    const target = await fs.resolve(imagePath, { cwd })
    if (!fs.contains(root, target)) throw new Error('Image is outside this workspace')
    const info = await this.ctx.fs.stat(target)
    if (info === undefined) throw new Error(`cannot read "${imagePath}": not found`)
    if (info.type !== 'file') throw new Error(`cannot read "${imagePath}": not a regular file`)
    const bytes = Buffer.from(await this.ctx.fs.readBytes(target, undefined, MAX_REFERENCE_BYTES))
    const sniffed = sniffImageMedia(bytes)
    return {
      path: imagePath,
      mediaType: sniffed.mediaType,
      bytes: bytes.length,
      data: bytes.toString('base64'),
    }
  }
}

async function decodeDataUrl(value) {
  const match = /^data:image\/[a-z0-9.+-]+;base64,([A-Za-z0-9+/=\s]+)$/i.exec(value.trim())
  if (!match) throw new Error("Unsupported image data URL")
  if (match[1].length > 4 * Math.ceil(MAX_REFERENCE_BYTES / 3)) throw new Error("Reference image is too large")
  const bytes = Buffer.from(match[1].replace(/\s+/g, ''), 'base64')
  if (bytes.length === 0) throw new Error('image data URL was empty')
  return imageReference(bytes)
}

async function readPathImage(ctx, exec, filePath) {
  const root = await ctx.fs.resolve(sessionCwd(exec))
  const target = await ctx.fs.resolve(filePath, resolveOptions(exec, filePath))
  if (!ctx.fs.contains(root, target)) throw new Error('Image references must be in the workspace or attached to this session')
  const info = await ctx.fs.stat(target, exec.signal)
  if (info === undefined) throw new Error(`cannot read "${target.displayPath}": not found`)
  if (info.type !== 'file') throw new Error(`cannot read "${target.displayPath}": not a regular file`)
  const bytes = Buffer.from(await ctx.fs.readBytes(target, exec.signal, MAX_REFERENCE_BYTES))
  ctx.emit('fs/observed', target, { kind: 'present', version: info.version }, exec)
  return imageReference(bytes)
}

async function readAttachmentImage(ctx, ref) {
  const attachments = ctx.get('attachments')
  if (!attachments || typeof attachments.readImage !== 'function') {
    throw new Error('no attachment service is mounted to resolve [Image #N] references')
  }
  const stored = await attachments.readImage({
    ...ref,
    attachmentId: AttachmentId(ref.attachmentId),
  })
  return imageReference(Buffer.from(stored.data))
}

async function resolveReference(ctx, exec, raw) {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (!value) throw new Error('image reference must be a non-empty string')
  if (value.startsWith('data:image/')) return decodeDataUrl(value)
  const token = parseAttachmentToken(value)
  if (token !== undefined) {
    const images = collectSessionImages(exec.agent?.session.events)
    const ref = images[token - 1]
    if (!ref) throw new Error(`no session image matches ${value}`)
    return readAttachmentImage(ctx, ref)
  }
  return readPathImage(ctx, exec, value)
}

function imageReference(bytes) {
  if (!bytes.length || bytes.length > MAX_REFERENCE_BYTES) throw new Error('Image exceeds the 20 MiB per-file limit or is empty')
  return { bytes, ...sniffImageMedia(bytes) }
}

async function runImageTool(ctx, args, exec, purpose) {
  const prompt = args.prompt.trim()
  if (!prompt) throw new Error('prompt is required')
  const signal = combinedSignal(exec, DEFAULT_TIMEOUT_MS)
  const output = await prepareWorkspaceImage(ctx, exec, signal)
  const provider = selectImageProvider(args.provider, process.env)
  const endpoint = await resolveEndpoint(ctx, exec, provider, purpose)
  const references = []
  if (purpose === 'edits') {
    if (!args.image?.length || args.image.length > 16) throw new Error('Provide between 1 and 16 reference images')
    let total = 0
    for (const ref of args.image) {
      const image = await resolveReference(ctx, exec, ref)
      total += image.bytes.length
      if (total > 40 * 1024 * 1024) throw new Error('References exceed the 40 MiB total limit')
      references.push(image)
    }
  }
  const result = await requestImage({ provider, endpoint, purpose, prompt, aspectRatio: args.aspect_ratio, quality: args.quality, references, signal })
  const { bytes } = result
  const { mediaType, extension } = imageReference(bytes)
  const path = await saveWorkspaceImage(ctx, exec, signal, bytes, extension, output)
  const target = await ctx.fs.resolve(path, resolveOptions(exec, path))
  const info = await ctx.fs.stat(target, signal)
  if (info) ctx.emit('fs/observed', target, { kind: 'present', version: info.version }, exec)
  return { path, bytes: bytes.length, mediaType, attached: false }
}

const providerParameters = {
  provider: { type: 'string', enum: IMAGE_PROVIDERS, description: 'Pick the backend when the user names OpenAI GPT Image or Grok Imagine. Otherwise use the configured backend.' },
  quality: { type: 'string', enum: OPENAI_QUALITIES, description: 'Optional OpenAI output quality. Omit for Grok.' },
}

export function apply(ctx) {
  new ImageGenService(ctx)
  ctx.typert.register(TYPERT)
  ctx.effect(() => ctx.skills.register({
    name: 'imagegen',
    description: 'Generate or edit raster images with the native DSH image tools and save them to the current workspace.',
    source: 'bundled',
    path: skillPath,
    resourceBase: { kind: 'directory', path: dirname(skillPath) },
    content: readFileSync(skillPath, 'utf8'),
  }))

  ctx.tools.register(defineTool({
    name: 'image_gen',
    description: 'Generate one image from a text prompt and return its workspace-relative path.',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    parameters: {
      ...providerParameters,
      prompt: {
        type: 'string',
        required: true,
        description: 'Text description of the image to generate.',
      },
      aspect_ratio: {
        type: 'string',
        enum: [...ASPECT_RATIOS],
        description: `Aspect ratio of the generated image. Defaults to '${DEFAULT_ASPECT_RATIO}'.`,
      },
    },
    output: IMAGE_OUTPUT,
    isConcurrencySafe: () => false,
    execute(args, exec) {
      return runImageTool(ctx, args, exec, 'generations')
    },
    presentCall(args) {
      return {
        card: 'generic',
        title: 'Generate image',
        kind: 'fetch',
        rawInput: args.prompt,
        locations: [{ path: OUTPUT_DIR }],
      }
    },
    presentResult(_args, result) {
      if (result.isError) return undefined
      const path = parseImagePathFromContent(result.content)
      return {
        card: 'generic',
        title: path ? `Generated ${path}` : 'Generated image',
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'image_edit',
    description: 'Edit an existing image or create a new image using visual references. Returns the workspace-relative path.',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    parameters: {
      ...providerParameters,
      prompt: {
        type: 'string',
        required: true,
        description: 'Text description of the desired edit or transformation.',
      },
      image: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: 'Reference image(s): "[Image #1]", a filesystem path, or a data URL.',
      },
      aspect_ratio: {
        type: 'string',
        enum: [...ASPECT_RATIOS],
        description: 'Output aspect ratio. Grok ignores it for a single reference.',
      },
    },
    output: IMAGE_OUTPUT,
    isConcurrencySafe: () => false,
    execute(args, exec) {
      return runImageTool(ctx, args, exec, 'edits')
    },
    presentCall(args) {
      return {
        card: 'generic',
        title: 'Edit image',
        kind: 'fetch',
        rawInput: args.prompt,
        locations: (args.image || [])
          .filter(value => typeof value === 'string' && !value.startsWith('data:') && !parseAttachmentToken(value))
          .map(path => ({ path })),
      }
    },
    presentResult(_args, result) {
      if (result.isError) return undefined
      const path = parseImagePathFromContent(result.content)
      return {
        card: 'generic',
        title: path ? `Edited ${path}` : 'Edited image',
      }
    },
  }))
}
