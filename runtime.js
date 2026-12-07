import { createRequire } from 'node:module'
import { isAbsolute, join } from 'node:path'

const dsh = suffix => `@deepseek-ai/dsh-${suffix}`
const peers = ['tools', 'credentials', 'attachment', 'typert-protocol', 'session'].map(dsh)

function resolveHost() {
  const local = createRequire(import.meta.url)
  try {
    for (const peer of [...peers, 'zod']) local.resolve(peer)
    return local
  } catch (error) {
    if (error?.code !== 'MODULE_NOT_FOUND') throw error
    const anchor = process.env.DSH_INSTALL_DIR
    if (!anchor || !isAbsolute(anchor)) throw error
    const host = createRequire(join(anchor, 'package.json'))
    if (host('./package.json').name !== '@deepseek-ai/dsh') throw error
    return host
  }
}

const load = resolveHost()
export const { defineTool } = load(dsh('tools'))
export const { credentialRef, isCredentialRefName } = load(dsh('credentials'))
export const { AttachmentId } = load(dsh('attachment'))
export const { TypertRemoteService } = load(dsh('typert-protocol'))
export const { SessionId } = load(dsh('session'))
export const { z } = load('zod')
