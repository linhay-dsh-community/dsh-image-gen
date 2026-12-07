export const IMAGE_PLUGIN = '@linhey/dsh-image-gen'

export function previewContribution(z) {
  const codec = (suffix, schema) => ({ mode: 'strict', typeSymbol: `${IMAGE_PLUGIN}#preview${suffix}`, create: () => schema })
  const request = z.object({ sessionId: z.string().min(1).max(512), path: z.string().min(1).max(200) }).strict()
  const result = z.object({ path: z.string(), mediaType: z.string(), bytes: z.number().int().nonnegative(), data: z.string().min(1) })
  return { package: IMAGE_PLUGIN, descriptors: [{
    id: `${IMAGE_PLUGIN}#imageGen/preview`,
    service: 'imageGen', namespace: 'imageGen', method: 'preview', invocation: { kind: 'direct' },
    parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec('Request', request) }],
    result: codec('Result', result),
  }] }
}
