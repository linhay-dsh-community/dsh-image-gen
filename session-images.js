export const GENERATED_IMAGE_PATH = /^images\/(\d+)\.(jpe?g|png|webp|gif)$/i

export function isGeneratedImagePath(value) {
  const normalized = typeof value === 'string' ? value.trim().replaceAll('\\', '/') : ''
  return GENERATED_IMAGE_PATH.test(normalized) ? normalized : undefined
}

export function parseImagePathFromText(text) {
  const match = /<path>\s*(images\/\d+\.(?:jpe?g|png|webp|gif))\s*<\/path>/i.exec(String(text || ''))
  return match ? match[1] : undefined
}

export function parseImagePathFromContent(content) {
  if (!Array.isArray(content)) return undefined
  for (const block of content) {
    if (block?.type === 'text') {
      const path = parseImagePathFromText(block.text)
      if (path) return path
    } else if (block?.type === 'tool-result') {
      const nested = parseImagePathFromContent(block.content)
      if (nested) return nested
    }
  }
  return undefined
}

function flattenText(content) {
  if (!Array.isArray(content)) return ''
  return content.map(block => {
    if (block?.type === 'text') return String(block.text || '')
    if (block?.type === 'tool-result') return flattenText(block.content)
    return ''
  }).join('\n')
}

export function collectGeneratedImagePaths(events) {
  const paths = []
  const seen = new Set()
  const imageToolNames = new Set(['image_gen', 'image_edit'])
  const imageCalls = new Set()
  const imageDispatches = new Map()
  for (const event of events || []) {
    const data = event?.data
    if (!data) continue
    if (event.type === 'tool/call' && imageToolNames.has(data.name) && data.callId) {
      imageCalls.add(data.callId)
    }
    if (event.type === 'tool/ptc-dispatch-start' && imageToolNames.has(data.name)
        && data.subCallId && data.rootCallId && data.parentCallId) {
      imageDispatches.set(data.subCallId, data)
    }
    let content
    if (event.type === 'tool/result') {
      const message = data.message
      if (!message || message.isError || !imageCalls.has(message.toolCallId)) continue
      content = message.content
    } else if (event.type === 'tool/ptc-dispatch') {
      const start = imageDispatches.get(data.subCallId)
      if (!start || data.isError !== false || data.name !== start.name
          || data.rootCallId !== start.rootCallId || data.parentCallId !== start.parentCallId) continue
      content = data.content
    } else {
      continue
    }
    const imagePath = parseImagePathFromContent(content)
    if (!imagePath || seen.has(imagePath)) continue
    if (!/<type>\s*image\s*<\/type>/i.test(flattenText(content))) continue
    seen.add(imagePath)
    paths.push(imagePath)
  }
  return paths
}
