import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { spawn } from 'node:child_process'
import { buildOpenAIRequest, requestImage, resolveProviderEndpoint, selectImageProvider } from '../providers.js'
import { collectGeneratedImagePaths, sniffImageMedia, buildGenerationPayload, providerProfileFromSettings } from '../logic.js'
import { workspaceDirectory, saveWorkspaceImage } from '../workspace.js'
import { z } from 'zod'
import { previewContribution } from '../preview-contract.js'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF9sAAAAASUVORK5CYII=', 'base64')
const fakeResponse = () => new Response(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }))
const openai = resolveProviderEndpoint({ provider: 'openai', env: {}, secret: 'fixture', purpose: 'generations' })

test('routes explicit providers and isolates credentials', () => {
  assert.equal(selectImageProvider(undefined, {}), 'grok')
  assert.equal(selectImageProvider(undefined, { DSH_IMAGE_GEN_PROVIDER: 'openai' }), 'openai')
  assert.equal(selectImageProvider('grok', { DSH_IMAGE_GEN_PROVIDER: 'openai' }), 'grok')
  assert.throws(() => resolveProviderEndpoint({ provider: 'openai', env: { DSH_IMAGE_GEN_API_KEY: 'grok-key' }, profile: { baseURL: 'https://grok.example' } }), /OPENAI_API_KEY/)
  assert.equal(openai.baseURL, 'https://api.openai.com')
  assert.equal(openai.model, 'gpt-image-2')
  assert.throws(() => resolveProviderEndpoint({ provider: 'grok', env: {}, profile: { baseURL: 'https://api.openai.com/v1' }, secret: 'fixture' }), /Select provider openai/)
})

test('OpenAI generation sends GPT Image JSON and decodes Base64', async () => {
  const image = await requestImage({ provider: 'openai', endpoint: openai, purpose: 'generations', prompt: 'A lighthouse', aspectRatio: '16:9', quality: 'low', fetchImpl: async (url, request) => {
    assert.equal(url, 'https://api.openai.com/v1/images/generations')
    assert.equal(request.headers['Content-Type'], 'application/json')
    assert.equal(request.headers.Authorization, 'Bearer fixture')
    assert.equal(request.redirect, 'error')
    assert.deepEqual(JSON.parse(request.body), { model: 'gpt-image-2', prompt: 'A lighthouse', size: '1536x864', n: 1, quality: 'low', output_format: 'png' })
    return fakeResponse()
  } })
  assert.deepEqual(image.bytes, png)
})

test('OpenAI edits send ordered multipart image files', async () => {
  const references = Array.from({ length: 2 }, () => ({ bytes: png, mediaType: 'image/png' }))
  const result = await requestImage({ provider: 'openai', endpoint: openai, purpose: 'edits', prompt: 'Combine', references, fetchImpl: async (url, request) => {
    assert.equal(url, 'https://api.openai.com/v1/images/edits')
    assert.equal(request.headers['Content-Type'], undefined)
    assert.equal(request.body.get('size'), 'auto')
    assert.deepEqual(request.body.getAll('image[]').map(image => image.name), ['reference-1.png', 'reference-2.png'])
    assert.deepEqual(Buffer.from(await request.body.getAll('image[]')[0].arrayBuffer()), png)
    return fakeResponse()
  } })
  assert.deepEqual(result.bytes, png)
  assert.throws(() => buildOpenAIRequest({ prompt: 'edit', endpoint: { model: 'gpt-image-1.5' }, aspectRatio: '16:9', references }), /supports auto/)
})

test('Grok preserves legacy generation and edit wire formats', async () => {
  for (const purpose of ['generations', 'edits']) {
    const endpoint = resolveProviderEndpoint({ provider: 'grok', env: {}, profile: { baseURL: 'https://grok.example/v1' }, secret: 'fixture-grok', purpose })
    const references = purpose === 'edits' ? [{ bytes: png, mediaType: 'image/png' }] : []
    const result = await requestImage({ provider: 'grok', endpoint, purpose, prompt: 'A lighthouse', aspectRatio: '16:9', references, fetchImpl: async (url, request) => {
      assert.equal(url, `https://grok.example/v1/images/${purpose}`)
      assert.equal(request.headers.Authorization, 'Bearer fixture-grok')
      const payload = JSON.parse(request.body)
      if (purpose === 'generations') assert.deepEqual(payload, buildGenerationPayload({ prompt: 'A lighthouse', aspectRatio: '16:9' }))
      else assert.deepEqual(payload, { model: 'grok-imagine-image', prompt: 'A lighthouse', n: 1, resolution: '1k', response_format: 'b64_json', image: { url: `data:image/png;base64,${png.toString('base64')}` } })
      return fakeResponse()
    } })
    assert.deepEqual(result.bytes, png)
  }
})

test('upstream errors do not trigger fallback or reveal response bodies', async () => {
  let calls = 0
  await assert.rejects(requestImage({ provider: 'openai', endpoint: openai, purpose: 'generations', prompt: 'test', fetchImpl: async () => {
    calls++
    return new Response('private provider error', { status: 429 })
  } }), /^Error: OpenAI Images API returned HTTP 429$/)
  assert.equal(calls, 1)
  assert.throws(() => sniffImageMedia(Buffer.from('not an image')), /Unsupported image format/)
})

test('writes two images without clobbering and refuses weaker confinement, symlinks, and read-only mode', async t => {
  const base = await mkdtemp(fileURLToPath(new URL('.image-gen-test-', import.meta.url)))
  t.after(() => rm(base, { recursive: true, force: true }))
  const root = await (await import('node:fs/promises')).realpath(base)
  const cwd = join(root, 'workspace')
  await mkdir(cwd)
  let mode = 'workspace-write'
  const policies = []
  const ctx = {
    sandboxPolicy: { resolve: () => ({ mode, workspaceRoot: cwd, additionalWritableRoots: [root] }) },
    fs: { processPathFromHostPath: path => path },
    sandbox: { confine(argv, policy) {
      policies.push(policy)
      return { argv, enforcement: 'full' }
    } },
    subprocess: testSubprocess,
  }
  const exec = { agent: { session: { header: { cwd } } } }
  const signal = new AbortController().signal
  const paths = await Promise.all([saveWorkspaceImage(ctx, exec, signal, png, 'png'), saveWorkspaceImage(ctx, exec, signal, png, 'png')])
  assert.deepEqual(paths.sort(), ['images/1.png', 'images/2.png'])
  assert.deepEqual(await readFile(join(cwd, paths[0])), png)
  assert.deepEqual((await readdir(join(cwd, 'images'))).sort(), ['1.png', '2.png'])
  assert.deepEqual(policies, Array.from({ length: 2 }, () => ({ mode: 'workspace-write', workspaceRoot: cwd })))
  ctx.sandbox.confine = argv => ({ argv, enforcement: 'partial' })
  await assert.rejects(saveWorkspaceImage(ctx, exec, signal, png, 'png'), /full workspace confinement/)
  assert.deepEqual((await readdir(join(cwd, 'images'))).sort(), ['1.png', '2.png'])
  ctx.sandbox.confine = argv => ({ argv, enforcement: 'full' })
  mode = 'read-only'
  await assert.rejects(workspaceDirectory(ctx, exec), /read-only/)
  mode = 'workspace-write'
  await rm(join(cwd, 'images'), { recursive: true })
  await symlink(root, join(cwd, 'images'), 'dir')
  await assert.rejects(saveWorkspaceImage(ctx, exec, signal, png, 'png'), /physical workspace directory/)
})

test('preview uses strict codecs for both request and response', () => {
  const [preview] = previewContribution(z).descriptors
  const input = preview.parameters[0].codec.create()
  assert.deepEqual(input.parse({ path: 'images/1.png', sessionId: 'session' }), { sessionId: 'session', path: 'images/1.png' })
  assert.throws(() => input.parse({ sessionId: 'session', path: 'x', extra: true }))
  assert.equal(preview.result.create().parse({ path: 'images/1.png', mediaType: 'image/png', bytes: png.length, data: png.toString('base64') }).bytes, png.length)
})

test('preview paths must come from a successful image tool result', () => {
  const content = [{ type: 'text', text: '<path>images/1.png</path>\n<type>image</type>' }]
  assert.deepEqual(collectGeneratedImagePaths([{ type: 'user/message', data: { content } }]), [])
  const call = { type: 'tool/call', data: { name: 'image_gen', callId: 'call-1' } }
  const result = { type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'call-1', content } } }
  assert.deepEqual(collectGeneratedImagePaths([result]), [])
  assert.deepEqual(collectGeneratedImagePaths([call, result]), ['images/1.png'])
})

test('preview accepts only a paired successful PTC image dispatch in the same session', () => {
  const ids = { rootCallId: 'root-1', parentCallId: 'program-1', subCallId: 'subcall-1' }
  const dispatch = { ...ids, name: 'image_gen', arguments: { prompt: 'Fixture' } }
  const content = [{ type: 'text', text: '<path>images/2.jpg</path>\n<type>image</type>' }]
  const start = { type: 'tool/ptc-dispatch-start', data: dispatch }
  const result = { type: 'tool/ptc-dispatch', data: { ...dispatch, isError: false, content } }
  assert.deepEqual(collectGeneratedImagePaths([start, result]), ['images/2.jpg'])
  assert.deepEqual(collectGeneratedImagePaths([result]), [])
  for (const fields of [{ isError: true }, { rootCallId: 'root-2' }, { parentCallId: 'program-2' }, { subCallId: 'subcall-2' }, { name: 'image_edit' }]) {
    assert.deepEqual(collectGeneratedImagePaths([start, { ...result, data: { ...result.data, ...fields } }]), [])
  }
  const other = { name: 'read_image' }
  assert.deepEqual(collectGeneratedImagePaths([
    { ...start, data: { ...start.data, ...other } }, { ...result, data: { ...result.data, ...other } },
  ]), [])
})

const testSubprocess = {
  spawn(spec) {
    const child = spawn(spec.argv[0], spec.argv.slice(1), { cwd: spec.cwd, stdio: 'pipe', signal: spec.signal })
    const output = { stdout: '', stderr: '' }
    for (const stream of ['stdout', 'stderr']) child[stream].on('data', chunk => { output[stream] += chunk })
    return {
      stdin: child.stdin,
      done: new Promise((resolve, reject) => {
        child.once('error', reject)
        child.once('close', exitCode => resolve({ exitCode }))
      }),
      terminate: () => child.kill(),
      collected: Object.fromEntries(Object.keys(output).map(stream => [stream, { readFrom: () => ({ text: output[stream] }) }])),
    }
  },
}

test('current host route directory selects exactly the live provider and its credential reference', () => {
  const route = { provider: 'fixture', settingsNs: 'route-owner', settingsPath: ['providers', 'fixture'] }
  const selected = { baseURL: 'https://images.example/v1', apiKeyEnv: 'FIXTURE_KEY' }
  const settings = [{ ns: 'route-owner', value: { providers: { other: { baseURL: 'https://other.example', apiKeyEnv: 'OTHER_KEY' }, fixture: selected } } }]
  assert.deepEqual(providerProfileFromSettings(settings, 'fixture', [route]), selected)
  assert.equal(providerProfileFromSettings(settings, 'other', [route]), undefined)
  const request = { provider: 'grok', profile: selected, secret: 'fixture', purpose: 'generations' }
  assert.throws(() => resolveProviderEndpoint({ ...request, env: { DSH_IMAGE_GEN_BASE_URL: 'https://override.example' } }), /set both/i)
  assert.throws(() => resolveProviderEndpoint({ ...request, env: { DSH_IMAGE_GEN_API_KEY: 'override-fixture' } }), /set both/i)
  const env = { DSH_IMAGE_GEN_BASE_URL: 'https://override.example', DSH_IMAGE_GEN_API_KEY: 'override-fixture' }
  const { baseURL, apiKey } = resolveProviderEndpoint({ ...request, env })
  assert.deepEqual({ baseURL, apiKey }, { baseURL: env.DSH_IMAGE_GEN_BASE_URL, apiKey: env.DSH_IMAGE_GEN_API_KEY })
})

test('Grok requires embedded image bytes from its one configured request', async () => {
  const endpoint = { baseURL: 'https://images.example', model: 'fixture', apiKey: 'fixture' }
  let calls = 0
  await assert.rejects(requestImage({ provider: 'grok', endpoint, purpose: 'generations', prompt: 'Shape', fetchImpl: async () => {
    calls++
    return new Response(JSON.stringify({ data: [{ url: 'https://images.example/render.png' }] }))
  } }), /embedded image/i)
  assert.equal(calls, 1)
})

test('client registers Chinese and English strings and reads the host locale on render', async () => {
  let plugin, active = 'zh', translations, row
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  runInNewContext(source, { window: { __ModuleLoader__: { load: value => { plugin = value } } } })
  const h = (type, props, ...children) => ({ type, props, children })
  const react = { createElement: h, useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot() }
  const registration = plugin.factory(() => react)
  assert.ok(registration.inject.includes('locale'))
  const locale = {
    register(_ns, entries) { translations = entries; return () => {} },
    bind: () => key => translations[active][key],
    subscribe: () => () => {},
    getSnapshot: () => ({ active }),
  }
  await registration.apply({
    remote: { $mount() {} }, locale, effect: start => start(),
    slots: { register(_slot, component) { row ??= component }, inject(_slot, start) { Array.from(start()) } },
  })
  const render = props => { const node = row(props); return JSON.stringify(node.type(node.props)) }
  const call = { phase: 'call', toolName: 'image_gen', block: {} }
  assert.match(render(call), /生成图片/)
  const failed = render({ phase: 'result', toolName: 'image_edit', block: { isError: true } })
  assert.match(failed, /编辑图片/)
  assert.match(failed, /图片处理失败/)
  active = 'en'
  assert.match(render(call), /Generate image/)
})
