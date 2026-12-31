import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { startUiServer } from '../ui/server.js'
import { runtimePath } from '../store.js'

function memoryStore() {
  const data = { pool: [], ui: { autoOpen: false, port: 8791 }, notes: {}, roles: [] }
  return {
    data,
    async read() {
      return structuredClone(data)
    },
    async write(patch) {
      Object.assign(data, structuredClone(patch))
      return structuredClone(data)
    },
  }
}

function fakeTools(calls) {
  return {
    dispatch_catalog: {
      name: 'dispatch_catalog',
      description: 'List configured routes and models',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: { render: () => [{ type: 'text', text: 'rendered catalog text' }] },
      async execute(args, exec) {
        calls.push({ tool: 'dispatch_catalog', args, signal: exec?.signal })
        return { providers: [] }
      },
    },
    dispatch_model: {
      name: 'dispatch_model',
      description: 'Send a prompt to a provider/model route',
      parameters: { type: 'object', properties: { prompt: { type: 'string' } }, additionalProperties: false },
      async execute(args, exec) {
        calls.push({ tool: 'dispatch_model', args, signal: exec?.signal })
        if (args?.prompt === 'boom') throw new Error('provider said no')
        return { reply: 'ok' }
      },
    },
  }
}

async function within(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'dispatch-api-'))
  const runtimeFile = path.join(dir, 'runtime.json')
  const store = memoryStore()
  const calls = []
  const server = await startUiServer({
    store,
    state: { entries: [] },
    catalog: async () => ({ providers: [] }),
    preferredPort: 0,
    dispatch: { tools: fakeTools(calls), runtimeFile },
  })
  const base = `http://127.0.0.1:${server.port}`
  const page = await fetch(`${base}/`)
  const token = /const TOKEN = '([0-9a-f]+)'/.exec(await page.text())[1]
  const call = (route, init = {}) => fetch(`${base}${route}`, {
    ...init,
    headers: { 'content-type': 'application/json', 'x-dispatch-token': token, ...(init.headers ?? {}) },
  })
  try {
    await fn({ server, token, call, runtimeFile, calls })
  } finally {
    await server.close()
    await rm(dir, { recursive: true, force: true })
  }
}

test('dispatch bridge requires the loopback token', async () => {
  await within(async ({ server }) => {
    const ping = await fetch(`http://127.0.0.1:${server.port}/api/dispatch/ping`)
    assert.equal(ping.status, 403)
    const call = await fetch(`http://127.0.0.1:${server.port}/api/dispatch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool: 'dispatch_catalog', args: {} }),
    })
    assert.equal(call.status, 403)
  })
})

test('POST /api/dispatch runs the tool and returns rendered text', async () => {
  await within(async ({ call, calls }) => {
    const ping = await call('/api/dispatch/ping')
    assert.equal(ping.status, 200)
    const pong = await ping.json()
    assert.equal(pong.ok, true)
    assert.equal(pong.pid, process.pid)

    const response = await call('/api/dispatch', { method: 'POST', body: JSON.stringify({ tool: 'dispatch_catalog', args: { provider: 'p1' } }) })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true, text: 'rendered catalog text' })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].tool, 'dispatch_catalog')
    assert.deepEqual(calls[0].args, { provider: 'p1' })
    assert.ok(calls[0].signal instanceof AbortSignal, 'tool execute receives an abort signal')
  })
})

test('tool failure and unknown tool come back as ok:false with the original text', async () => {
  await within(async ({ call }) => {
    const failure = await call('/api/dispatch', { method: 'POST', body: JSON.stringify({ tool: 'dispatch_model', args: { prompt: 'boom' } }) })
    assert.equal(failure.status, 200)
    assert.deepEqual(await failure.json(), { ok: false, text: 'provider said no' })

    const unknown = await call('/api/dispatch', { method: 'POST', body: JSON.stringify({ tool: 'dispatch_open_ui', args: {} }) })
    const body = await unknown.json()
    assert.equal(body.ok, false)
    assert.match(body.text, /unknown dispatch tool/)

    const malformed = await call('/api/dispatch', { method: 'POST', body: JSON.stringify({ tool: 'dispatch_catalog', args: [1, 2] }) })
    const malformedBody = await malformed.json()
    assert.equal(malformedBody.ok, false)
    assert.match(malformedBody.text, /args/)
  })
})

test('runtime discovery file carries port, token, pid and a tool schema snapshot', async () => {
  await within(async ({ server, token, runtimeFile }) => {
    const record = JSON.parse(await readFile(runtimeFile, 'utf8'))
    assert.equal(record.port, server.port)
    assert.equal(record.token, token)
    assert.equal(record.pid, process.pid)
    assert.equal(record.url, `http://127.0.0.1:${server.port}/`)
    assert.deepEqual(record.tools.map(tool => tool.name), ['dispatch_catalog', 'dispatch_model'])
    assert.equal(record.tools[1].description, 'Send a prompt to a provider/model route')
    assert.equal(record.tools[1].inputSchema.type, 'object')
  })
})

test('runtime discovery file is removed when the server closes', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dispatch-api-'))
  const runtimeFile = path.join(dir, 'runtime.json')
  const server = await startUiServer({
    store: memoryStore(),
    state: { entries: [] },
    catalog: async () => ({ providers: [] }),
    preferredPort: 0,
    dispatch: { tools: fakeTools([]), runtimeFile },
  })
  await readFile(runtimeFile, 'utf8')
  await server.close()
  await assert.rejects(readFile(runtimeFile, 'utf8'), { code: 'ENOENT' })
  await rm(dir, { recursive: true, force: true })
})

test('without a dispatch option no discovery file is written and the bridge routes are absent', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dispatch-api-'))
  const runtimeFile = path.join(dir, 'runtime.json')
  const server = await startUiServer({
    store: memoryStore(),
    state: { entries: [] },
    catalog: async () => ({ providers: [] }),
    preferredPort: 0,
  })
  try {
    const page = await fetch(`http://127.0.0.1:${server.port}/`)
    const token = /const TOKEN = '([0-9a-f]+)'/.exec(await page.text())[1]
    const ping = await fetch(`http://127.0.0.1:${server.port}/api/dispatch/ping`, { headers: { 'x-dispatch-token': token } })
    assert.equal(ping.status, 404)
    await assert.rejects(readFile(runtimeFile, 'utf8'), { code: 'ENOENT' })
  } finally {
    await server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('runtimePath follows the store directory unless overridden', () => {
  const before = process.env.DSH_DISPATCH_STORE
  const override = process.env.DSH_DISPATCH_RUNTIME
  try {
    delete process.env.DSH_DISPATCH_RUNTIME
    process.env.DSH_DISPATCH_STORE = path.join(tmpdir(), 'dispatch-x', 'store.json')
    assert.equal(runtimePath(), path.join(tmpdir(), 'dispatch-x', 'runtime.json'))
    process.env.DSH_DISPATCH_RUNTIME = path.join(tmpdir(), 'custom-runtime.json')
    assert.equal(runtimePath(), path.join(tmpdir(), 'custom-runtime.json'))
  } finally {
    if (before === undefined) delete process.env.DSH_DISPATCH_STORE
    else process.env.DSH_DISPATCH_STORE = before
    if (override === undefined) delete process.env.DSH_DISPATCH_RUNTIME
    else process.env.DSH_DISPATCH_RUNTIME = override
  }
})
