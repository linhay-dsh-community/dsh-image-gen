export const PLUGIN_ID = '@linhey/dsh-image-gen'
export const DEFAULT_MODEL = 'grok-imagine-image-quality'
export const DEFAULT_EDIT_MODEL = 'grok-imagine-image'
export const DEFAULT_ASPECT_RATIO = 'auto'
export const DEFAULT_RESOLUTION = '1k'
export const DEFAULT_TIMEOUT_MS = 300_000
export const OUTPUT_DIR = 'images'
export const MAX_REFERENCE_BYTES = 20 * 1024 * 1024

export const ASPECT_RATIOS = Object.freeze([
  'auto',
  '1:1',
  '16:9',
  '9:16',
  '4:3',
  '3:4',
  '3:2',
  '2:3',
  '2:1',
  '1:2',
])

const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff])
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47])
const GIF_MAGIC = Buffer.from('GIF')
const WEBP_RIFF = Buffer.from('RIFF')
const WEBP_WEBP = Buffer.from('WEBP')
const NUMBERED_IMAGE = /^(\d+)\.(jpe?g|png|webp|gif)$/i

export function normalizeAspectRatio(raw) {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (!value) return DEFAULT_ASPECT_RATIO
  const match = ASPECT_RATIOS.find(ratio => ratio.toLowerCase() === value.toLowerCase())
  if (!match) {
    throw new Error(`aspect_ratio must be one of ${ASPECT_RATIOS.join(', ')}`)
  }
  return match
}

export function joinImagesUrl(baseURL, endpoint) {
  const trimmed = String(baseURL || '').trim().replace(/\/+$/, '')
  if (!trimmed) throw new Error('image generation base URL is empty')
  const suffix = endpoint === 'edits' ? 'edits' : 'generations'
  if (/\/v1\/images$/i.test(trimmed)) return `${trimmed}/${suffix}`
  if (/\/v1$/i.test(trimmed)) return `${trimmed}/images/${suffix}`
  return `${trimmed}/v1/images/${suffix}`
}

function firstNonEmpty(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

export function providerProfileFromSettings(settings, provider, directory) {
  const route = directory?.find(entry => entry.provider === provider)
  if (!route) return undefined
  let profile = settings?.find(section => section.ns === route.settingsNs)?.value
  for (const key of route.settingsPath) {
    if (!profile || typeof profile !== 'object' || !Object.hasOwn(profile, key)) return undefined
    profile = profile[key]
  }
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return undefined
  return { baseURL: firstNonEmpty(profile.baseURL, route.defaultBaseURL), apiKeyEnv: profile.apiKeyEnv }
}

export function resolveImageEndpoint({
  env = {},
  profile,
  secret,
  purpose = 'generations',
} = {}) {
  const overrideURL = firstNonEmpty(env.DSH_IMAGE_GEN_BASE_URL)
  const overrideKey = firstNonEmpty(env.DSH_IMAGE_GEN_API_KEY)
  if (Boolean(overrideURL) !== Boolean(overrideKey)) {
    throw new Error('Set both DSH_IMAGE_GEN_BASE_URL and DSH_IMAGE_GEN_API_KEY, or use the current model provider for both')
  }
  const baseURL = overrideURL || firstNonEmpty(profile?.baseURL)
  const apiKey = overrideURL ? overrideKey : firstNonEmpty(secret)
  if (!baseURL) {
    throw new Error(
      'image generation has no base URL; set DSH_IMAGE_GEN_BASE_URL or configure the current model provider base URL',
    )
  }
  if (!apiKey) {
    throw new Error(
      'image generation has no API key; set DSH_IMAGE_GEN_API_KEY or store the current model provider key',
    )
  }
  const generationModel = firstNonEmpty(env.DSH_IMAGE_GEN_MODEL) || DEFAULT_MODEL
  const editModel = firstNonEmpty(env.DSH_IMAGE_GEN_EDIT_MODEL) || DEFAULT_EDIT_MODEL
  return {
    baseURL,
    apiKey,
    model: purpose === 'edits' ? editModel : generationModel,
    apiKeyEnv: !overrideURL && typeof profile?.apiKeyEnv === 'string' ? profile.apiKeyEnv : undefined,
  }
}

export async function readBoundedBody(response, maxBytes) {
  const chunks = []
  let size = 0
  for await (const chunk of response.body ?? []) {
    size += chunk.length
    if (size > maxBytes) throw new Error('Image response exceeds the permitted size')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

export const MAX_IMAGE_JSON_BYTES = 4 * Math.ceil(MAX_REFERENCE_BYTES / 3) + 65536

export async function postImageRequest({
  fetchImpl = globalThis.fetch,
  url,
  apiKey,
  payload,
  signal,
}) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('image generation fetch implementation is missing')
  }
  let response
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal,
      redirect: 'error',
    })
  } catch (error) {
    if (error?.name === 'AbortError') throw error
    throw new Error(`Image generation API request failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  const bodyText = (await readBoundedBody(response, response.ok ? MAX_IMAGE_JSON_BYTES : 65536)).toString("utf8")
  if (!response.ok) throw new Error(`Grok Images API returned HTTP ${response.status}`)
  let parsed
  try {
    parsed = JSON.parse(bodyText)
  } catch {
    throw new Error("Could not parse the Grok Images API response")
  }
  return parseImageResponse(parsed)
}

export function sniffImageMedia(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || [])
  if (buf.length >= 3 && buf.subarray(0, 3).equals(JPEG_MAGIC)) {
    return { mediaType: 'image/jpeg', extension: 'jpg' }
  }
  if (buf.length >= 4 && buf.subarray(0, 4).equals(PNG_MAGIC)) {
    return { mediaType: 'image/png', extension: 'png' }
  }
  if (buf.length >= 3 && buf.subarray(0, 3).equals(GIF_MAGIC)) {
    return { mediaType: 'image/gif', extension: 'gif' }
  }
  if (buf.length >= 12 && buf.subarray(0, 4).equals(WEBP_RIFF) && buf.subarray(8, 12).equals(WEBP_WEBP)) {
    return { mediaType: 'image/webp', extension: 'webp' }
  }
  throw new Error('Unsupported image format. Use PNG, JPEG, WebP or GIF.')
}

export function nextImageNumber(names) {
  let max = 0
  for (const name of names || []) {
    const match = NUMBERED_IMAGE.exec(String(name))
    if (!match) continue
    const n = Number(match[1])
    if (Number.isSafeInteger(n) && n > max) max = n
  }
  return max + 1
}

export function buildGenerationPayload({ prompt, aspectRatio, model }) {
  const text = typeof prompt === 'string' ? prompt.trim() : ''
  if (!text) throw new Error('prompt is required')
  return {
    model: model || DEFAULT_MODEL,
    prompt: text,
    n: 1,
    aspect_ratio: normalizeAspectRatio(aspectRatio),
    resolution: DEFAULT_RESOLUTION,
    response_format: 'b64_json',
  }
}

export function buildEditPayload({ prompt, images, aspectRatio, model }) {
  const text = typeof prompt === 'string' ? prompt.trim() : ''
  if (!text) throw new Error('prompt is required')
  const refs = (images || []).map(image => {
    if (typeof image !== 'string' || !image.trim()) {
      throw new Error('each image reference must be a non-empty string')
    }
    return { url: image.trim() }
  })
  if (refs.length === 0) {
    throw new Error('image_edit requires at least one reference image. Use image_gen for text-only generation.')
  }
  const payload = {
    model: model || DEFAULT_MODEL,
    prompt: text,
    n: 1,
    resolution: DEFAULT_RESOLUTION,
    response_format: 'b64_json',
  }
  if (refs.length === 1) {
    payload.image = refs[0]
  } else {
    payload.images = refs
    payload.aspect_ratio = normalizeAspectRatio(aspectRatio)
  }
  return payload
}

export function decodeBase64Image(raw) {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (!value) throw new Error('image generation returned no image data')
  const comma = value.indexOf(',')
  const encoded = value.startsWith('data:') && comma >= 0 ? value.slice(comma + 1) : value
  const bytes = Buffer.from(encoded.replace(/\s+/g, ''), 'base64')
  if (bytes.length === 0) throw new Error('image generation returned empty image data')
  return bytes
}

function firstImageEntry(body) {
  if (!body || typeof body !== 'object') return undefined
  if (Array.isArray(body.data) && body.data.length > 0) return body.data[0]
  if (Array.isArray(body.images) && body.images.length > 0) return body.images[0]
  if (body.image && typeof body.image === 'object') return body.image
  return undefined
}

export function parseImageResponse(body) {
  const errorMessage = body?.error?.message || body?.message
  if (typeof errorMessage === 'string' && errorMessage.trim() && !firstImageEntry(body)) {
    throw new Error(errorMessage.trim())
  }
  const entry = firstImageEntry(body)
  if (!entry || typeof entry !== 'object') {
    throw new Error('image generation returned no image data')
  }
  const encoded = entry.b64_json || entry.b64 || entry.base64
  if (typeof encoded === 'string' && encoded.trim()) {
    return { kind: 'b64', bytes: decodeBase64Image(encoded) }
  }
  throw new Error('Image generation returned no embedded image data. Configure the backend to return b64_json.')
}

export function parseUpstreamError(status, bodyText) {
  const preview = String(bodyText || '').trim()
  try {
    const parsed = JSON.parse(preview)
    const message = parsed?.error?.message || parsed?.message
    if (typeof message === 'string' && message.trim()) {
      return `Image generation failed with HTTP ${status}: ${message.trim()}`
    }
  } catch {
    // Keep the truncated body when the upstream did not return JSON.
  }
  const truncated = preview.replace(/\s+/g, ' ').slice(0, 240)
  return truncated
    ? `Image generation failed with HTTP ${status}: ${truncated}`
    : `Image generation failed with HTTP ${status}`
}

export function parseAttachmentToken(value) {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  if (!trimmed) return undefined
  const inner = trimmed.startsWith('[') && trimmed.endsWith(']')
    ? trimmed.slice(1, -1).trim()
    : trimmed
  const rest = inner.slice(0, 5).toLowerCase() === 'image' ? inner.slice(5).trim() : inner
  const digits = rest.startsWith('#') ? rest.slice(1).trim() : ''
  const n = Number(digits)
  return Number.isSafeInteger(n) && n >= 1 ? n : undefined
}

export function dataUrlFromBytes(bytes, mediaType) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  return `data:${mediaType};base64,${buf.toString('base64')}`
}

export function collectContentImages(content, images) {
  if (!Array.isArray(content)) return
  for (const block of content) {
    if (block?.type === 'image' && block.attachment) {
      images.push(block.attachment)
      continue
    }
    if (block?.type === 'tool-result' && Array.isArray(block.content)) {
      collectContentImages(block.content, images)
    }
  }
}

export function collectSessionImages(events) {
  const images = []
  for (const event of events || []) {
    if (event?.type === 'user/message') {
      collectContentImages(event.data?.content, images)
    } else if (event?.type === 'tool/result') {
      collectContentImages(event.data?.message?.content, images)
    }
  }
  return images
}

export function formatImageOutput(value) {
  const attached = value.attached
    ? `${value.mediaType} image, ${value.width}x${value.height} px, ${value.bytes} bytes`
    : `${value.mediaType} image, ${value.bytes} bytes`
  return `<path>${value.path}</path>
<type>image</type>
<content>
${attached}
</content>`
}

export {
  GENERATED_IMAGE_PATH,
  collectGeneratedImagePaths,
  isGeneratedImagePath,
  parseImagePathFromContent,
  parseImagePathFromText,
} from './session-images.js'
