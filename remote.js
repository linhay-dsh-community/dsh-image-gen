import { z } from './runtime.js'
import { previewContribution } from './preview-contract.js'

export const TYPERT_REMOTE = previewContribution(z)
export const TYPERT = { package: TYPERT_REMOTE.package, face: 'host', schemas: [], invocations: TYPERT_REMOTE.descriptors }
export default TYPERT_REMOTE
