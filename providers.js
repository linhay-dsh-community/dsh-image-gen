import { buildEditPayload, buildGenerationPayload, dataUrlFromBytes, joinImagesUrl, normalizeAspectRatio, parseImageResponse, postImageRequest, resolveImageEndpoint, readBoundedBody, MAX_IMAGE_JSON_BYTES } from './logic.js'

export const IMAGE_PROVIDERS = ['grok', 'openai']
export const OPENAI_QUALITIES = ['auto', 'low', 'medium', 'high']
const OPENAI_ORIGIN = 'https://api.openai.com'
const OPENAI_ASPECT_SIZES = {
  auto: 'auto', '1:1': '1024x1024', '16:9': '1536x864', '9:16': '864x1536',
  '4:3': '1280x960', '3:4': '960x1280', '3:2': '1536x1024', '2:3': '1024x1536',
  '2:1': '1536x768', '1:2': '768x1536',
}
const LEGACY_OPENAI_MODELS = new Set(['gpt-image-1.5', 'gpt-image-1', 'gpt-image-1-mini'])
const OPENAI_IMAGE_TYPES = new Map([['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/webp', 'webp']])
const MAX_OPENAI_REFERENCE_BYTES = 40 * 1024 * 1024

export function selectImageProvider(requested, env) {
  const provider = requested ?? (env.DSH_IMAGE_GEN_PROVIDER?.trim() || 'grok')
  if (!IMAGE_PROVIDERS.includes(provider)) throw new Error('Image provider must be grok or openai')
  return provider
}

export function resolveProviderEndpoint({ provider, env, profile, secret, purpose }) {
  if (provider === 'openai') {
    const apiKey = secret?.trim() || env.OPENAI_API_KEY?.trim()
    if (!apiKey) throw new Error('OpenAI image generation requires an OPENAI_API_KEY credential')
    return {
      baseURL: OPENAI_ORIGIN,
      apiKey,
      model: env.DSH_OPENAI_IMAGE_MODEL?.trim() || 'gpt-image-2',
    }
  }
  const endpoint = resolveImageEndpoint({ env, profile, secret, purpose })
  if (new URL(endpoint.baseURL).origin === OPENAI_ORIGIN) {
    throw new Error('Select provider openai for api.openai.com, or configure a Grok Images base URL')
  }
  return endpoint
}

export function buildOpenAIRequest({ prompt, endpoint, aspectRatio, quality, references = [] }) {
  const ratio = normalizeAspectRatio(aspectRatio)
  const size = OPENAI_ASPECT_SIZES[ratio]
  if (LEGACY_OPENAI_MODELS.has(endpoint.model) && ratio !== "auto") {
    if (!['1:1', '3:2', '2:3'].includes(ratio)) throw new Error(`${endpoint.model} supports auto, 1:1, 3:2 and 2:3`)
  }
  const fields = { model: endpoint.model, prompt, n: 1, size, quality: quality ?? "auto", output_format: "png" }
  if (!OPENAI_QUALITIES.includes(fields.quality)) throw new Error('Invalid OpenAI image quality')
  if (!references.length) {
    return { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fields) }
  }
  if (references.length > 16 || references.reduce((total, image) => total + image.bytes.length, 0) > MAX_OPENAI_REFERENCE_BYTES) {
    throw new Error('OpenAI edits accept up to 16 reference images and 40 MiB total in this plugin')
  }
  const body = new FormData()
  for (const [key, value] of Object.entries(fields)) body.set(key, String(value))
  for (const [index, image] of references.entries()) {
    const extension = OPENAI_IMAGE_TYPES.get(image.mediaType)
    if (!extension) throw new Error('OpenAI edit references must be PNG, JPEG or WebP')
    body.append('image[]', new Blob([image.bytes], { type: image.mediaType }), `reference-${index + 1}.${extension}`)
  }
  return { headers: {}, body }
}

export async function requestImage({ provider, endpoint, purpose, prompt, aspectRatio, quality, references = [], signal, fetchImpl = globalThis.fetch }) {
  const url = joinImagesUrl(endpoint.baseURL, purpose)
  if (provider === 'openai') {
    const { headers, body } = buildOpenAIRequest({ prompt, endpoint, aspectRatio, quality, references })
    const response = await fetchImpl(url, { method: 'POST', headers: { ...headers, Authorization: `Bearer ${endpoint.apiKey}` }, body, signal, redirect: 'error' })
    if (!response.ok) throw new Error(`OpenAI Images API returned HTTP ${response.status}`)
    const data = JSON.parse((await readBoundedBody(response, MAX_IMAGE_JSON_BYTES)).toString("utf8"))
    return parseImageResponse(data)
  }
  if (quality !== undefined) throw new Error('Quality is only available for the OpenAI backend')
  const input = { prompt, aspectRatio, model: endpoint.model }
  const payload = purpose === 'edits'
    ? buildEditPayload({ ...input, images: references.map(ref => dataUrlFromBytes(ref.bytes, ref.mediaType)) })
    : buildGenerationPayload(input)
  return postImageRequest({ url, apiKey: endpoint.apiKey, payload, signal, fetchImpl })
}
