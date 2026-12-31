import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'
import { createServer } from 'node:net'
import { writeStore } from '../store.js'

/** Reserve a free loopback port, then release it for the plugin's UI server. */
async function freePort() {
  const probe = createServer()
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address()
  await new Promise(resolve => probe.close(resolve))
  return port
}

/** Configurable provider route (no pool throttle/jobs needed for its reply). */
const configurable = () => [{ provider: 'wb1', settingsNs: 'dsh-connect-workbuddy' }]

function fakeHost() {
  const cleanups = []
  const registered = []
  const host = {
    cleanups,
    registered,
    effect(setup) {
      const cleanup = setup()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return cleanup
    },
    on() { return () => {} },
    tools: { register: (tool) => { registered.push(tool.name); return () => {} } },
    llm: {
      listProviders: () => [{ id: 'wb1', name: 'wb1' }],
      listModels: async () => [{ id: 'm-1' }],
      listConfigurableProviders: configurable,
      stream: () => (async function* () {
        yield { type: 'text-delta', text: 'plain answer' }
        yield { type: 'finish', reason: { kind: 'ok' } }
      })(),
    },
  }
  return host
}

test('the WorkBuddy bridge runs the real plugin tools through the loopback endpoint', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-bridge-live-'))
  const previousStore = process.env.DSH_DISPATCH_STORE
  const previousRuntime = process.env.DSH_DISPATCH_RUNTIME
  process.env.DSH_DISPATCH_STORE = join(dir, 'store.json')
  delete process.env.DSH_DISPATCH_RUNTIME
  const host = fakeHost()
  try {
    // A free port keeps the test away from the user's running DSH UI.
    const port = await freePort()
    await writeStore({ pool: [{ provider: 'wb1', model: 'm-1' }], ui: { autoOpen: false, port } })
    await apply(host, {})
    const runtime = JSON.parse(await readFile(join(dir, 'runtime.json'), 'utf8'))
    assert.equal(runtime.tools.length, 5)
    assert.deepEqual(runtime.tools.map(tool => tool.name).sort(), [
      'dispatch_catalog', 'dispatch_model', 'dispatch_open_ui', 'dispatch_permissions', 'dispatch_ui_status',
    ])

    const call = (path, init = {}) => fetch(`${runtime.url}api/${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', 'x-dispatch-token': runtime.token, ...(init.headers ?? {}) },
    }).then(async response => ({ status: response.status, body: await response.json() }))

    const ping = await call('dispatch/ping')
    assert.equal(ping.status, 200)
    assert.equal(ping.body.ok, true)

    const catalog = await call('dispatch', { method: 'POST', body: JSON.stringify({ tool: 'dispatch_catalog', args: {} }) })
    assert.equal(catalog.body.ok, true)
    assert.match(catalog.body.text, /wb1/, 'rendered catalog text names the configured provider')

    const dispatched = await call('dispatch', { method: 'POST', body: JSON.stringify({ tool: 'dispatch_model', args: { provider: 'wb1', model: 'm-1', prompt: 'hi' } }) })
    assert.equal(dispatched.body.ok, true)
    assert.match(dispatched.body.text, /plain answer/, 'reply text comes back rendered')

    const refused = await call('dispatch', { method: 'POST', body: JSON.stringify({ tool: 'dispatch_model', args: { provider: 'wb1', model: 'm-1', prompt: 'hi', tools: 'full' } }) })
    assert.equal(refused.body.ok, true)

    const unknown = await call('dispatch', { method: 'POST', body: JSON.stringify({ tool: 'center_status', args: {} }) })
    assert.equal(unknown.body.ok, false)
    assert.match(unknown.body.text, /unknown dispatch tool/)
  } finally {
    for (const cleanup of host.cleanups.reverse()) {
      try { await cleanup?.() } catch {}
    }
    if (previousStore === undefined) delete process.env.DSH_DISPATCH_STORE
    else process.env.DSH_DISPATCH_STORE = previousStore
    if (previousRuntime !== undefined) process.env.DSH_DISPATCH_RUNTIME = previousRuntime
    await rm(dir, { recursive: true, force: true })
  }
})
