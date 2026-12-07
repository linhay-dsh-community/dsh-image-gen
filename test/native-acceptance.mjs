import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

test('desktop host generates, edits, saves, and previews images with a fixture provider', { timeout: 25000 }, async t => {
  assert.ok(process.versions.electron && process.env.DSH_INSTALL_DIR, 'Run with the installed DSH desktop runtime')
  const load = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
  const { version } = load('./package.json')
  const { engines, peerDependencies } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const { satisfies } = load('semver')
  assert.ok(satisfies(version, engines.dsh), `Bundle must admit DSH ${version}`)
  for (const [name, range] of Object.entries(peerDependencies)) {
    const { version: peerVersion } = load(`${name}/package.json`)
    assert.ok(satisfies(peerVersion, range), `Bundle must support ${name}@${peerVersion}`)
  }
  const builtin = suffix => load(`@deepseek-ai/dsh-${suffix}`).default
  const { Context } = load('@deepseek-ai/cordis')
  const { apply, inject } = await import('../index.js')
  const { formatImageOutput } = await import('../logic.js')
  const root = await mkdtemp(fileURLToPath(new URL('.image-gen-native-', import.meta.url)))
  const cwd = join(root, 'workspace')
  const ctx = new Context()
  const disposers = []
  const originalFetch = globalThis.fetch
  const previousProfile = process.env.DSH_PROFILE_DIR
  process.env.DSH_PROFILE_DIR = root
  t.after(async () => {
    try {
      for (const stop of disposers.reverse()) await stop()
    } finally {
      globalThis.fetch = originalFetch
      if (previousProfile === undefined) delete process.env.DSH_PROFILE_DIR
      else process.env.DSH_PROFILE_DIR = previousProfile
      await rm(root, { recursive: true, force: true })
    }
  })
  const provide = (key, value) => disposers.push(ctx.provide(key, value))
  const mount = async (plugin, config = {}) => {
    const fiber = ctx.plugin(plugin, config)
    disposers.push(() => fiber.dispose())
    await fiber
  }
  await mkdir(cwd)
  let mode = 'workspace-write'
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF9sAAAAASUVORK5CYII=', 'base64')
  const session = { header: { cwd }, events: [], requestHeader: () => ({ config: { provider: 'fixture' } }) }
  const signal = AbortSignal.timeout(15000)
  const exec = { agent: { session, options: { provider: 'other' } }, signal }
  const observed = []
  let urlOnly = false
  globalThis.fetch = async (url, { method, headers, body }) => {
    assert.equal(method, 'POST')
    assert.equal(headers.Authorization, 'Bearer acceptance-fixture')
    assert.ok(['generations', 'edits'].some(endpoint => url === `https://images.example/v1/images/${endpoint}`))
    observed.push({ url, payload: JSON.parse(body) })
    const entry = urlOnly ? { url: 'https://images.example/output.png' } : { b64_json: png.toString('base64') }
    return new Response(JSON.stringify({ data: [entry] }))
  }
  provide('remoteAccess', { decide: () => ({ kind: 'allow' }) })
  provide('sandboxPolicy', { resolve: () => ({ mode, workspaceRoot: cwd }) })
  provide('settings', { describe(options) {
    assert.deepEqual(options, { redactSecrets: true })
    return [{ ns: 'fixture-owner', value: { providers: { fixture: { baseURL: 'https://images.example/v1', apiKeyEnv: 'IMAGE_ACCEPTANCE_KEY' } } } }]
  } })
  provide('llm', { listConfigurableProviders: () => [{ provider: 'fixture', settingsNs: 'fixture-owner', settingsPath: ['providers', 'fixture'] }] })
  provide('credentials', { resolve(reference) {
    assert.equal(reference, 'IMAGE_ACCEPTANCE_KEY')
    return { value: 'acceptance-fixture' }
  } })
  provide('sessions', { get: id => id === 'image-native-test' ? session : undefined })
  const storedEvents = []
  let closedReads = 0
  provide('sessionPersistence', { open(id, access) {
    assert.equal(id, 'image-native-test')
    assert.equal(access, 'read')
    return { header: session.header, read: async () => ({ events: storedEvents }), close: async () => { closedReads++ } }
  } })
  provide('systemPrompt', { tools: () => {} })
  let skill
  provide('skills', { register(value) { skill = value; return () => {} } })
  for (const [name, service] of [
    ['subprocess-local', 'subprocess'], ['sandbox-local', 'sandbox'], ['fs-local', 'fs'],
    ['typert-registry', 'typert'], ['api-gateway', 'typertGateway'], ['tools', 'tools'],
  ]) {
    await mount(builtin(name))
    assert.ok(ctx.get(service), `${name} failed to mount ${service}`)
  }
  await mount({ apply, inject })
  assert.equal(skill?.name, 'imagegen')
  const gen = ctx.tools.get('image_gen')
  const edit = ctx.tools.get('image_edit')
  assert.ok(gen && edit)
  const generation = await gen.execute({ prompt: 'Acceptance fixture' }, exec)
  const edited = await edit.execute({ prompt: 'Acceptance edit', image: [generation.path] }, exec)
  assert.equal(generation.path, 'images/1.png')
  assert.equal(edited.path, 'images/2.png')
  assert.deepEqual(await readFile(join(cwd, edited.path)), png)
  assert.ok(observed[1].payload.image.url.startsWith('data:image/png;base64,'))
  session.events.push(
    { type: 'tool/call', data: { name: 'image_gen', callId: 'fixture-call' } },
    { type: 'tool/result', data: { message: { toolCallId: 'fixture-call', content: [{ type: 'text', text: formatImageOutput(generation) }] } } },
  )
  const peer = { id: 'fixture-owner', ctx, principal: { kind: 'owner' }, interactions: 'answer', signal }
  const preview = path => ctx.typertGateway.invoke({ namespace: 'imageGen', method: 'preview', args: { request: { sessionId: 'image-native-test', path } }, peer })
  const result = await preview(generation.path)
  assert.deepEqual(Buffer.from(result.data, 'base64'), png)
  await assert.rejects(preview(edited.path), /no successful generation or edit result/)
  const dispatch = { rootCallId: 'root-1', parentCallId: 'fixture-parent', subCallId: 'fixture-subcall', name: 'image_edit' }
  storedEvents.push(
    { type: 'tool/ptc-dispatch-start', data: dispatch },
    { type: 'tool/ptc-dispatch', data: { ...dispatch, isError: false, content: [{ type: 'text', text: formatImageOutput(edited) }] } },
  )
  assert.deepEqual(Buffer.from((await preview(edited.path)).data, 'base64'), png)
  assert.equal(closedReads, 2)
  mode = 'read-only'
  await assert.rejects(gen.execute({ prompt: 'Read-only fixture' }, exec), /read-only/)
  assert.equal(observed.length, 2)
  mode = 'workspace-write'
  urlOnly = true
  await assert.rejects(gen.execute({ prompt: 'URL-only fixture' }, exec), /embedded image/)
  assert.equal(observed.length, 3)
})
