import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const MCP_PATH = fileURLToPath(new URL('../mcp/server.js', import.meta.url))
const TOKEN = 'bridge-token-123'

const TOOL_SCHEMAS = [
  {
    name: 'dispatch_model',
    description: 'Send a prompt to a provider/model route',
    inputSchema: { type: 'object', properties: { prompt: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'dispatch_permissions',
    description: 'List tool permission presets',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
]

/** Minimal JSON-RPC client over the MCP server's stdio. */
class McpClient {
  constructor(child) {
    this.child = child
    this.received = []
    this.waiting = new Map()
    this.lines = createInterface({ input: child.stdout })
    this.lines.on('line', (line) => {
      if (line.trim() === '') return
      const message = JSON.parse(line)
      this.received.push(message)
      const waiter = message.id === undefined ? undefined : this.waiting.get(message.id)
      if (waiter !== undefined) {
        this.waiting.delete(message.id)
        waiter.resolve(message)
      }
    })
  }

  send(message) {
    this.child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  request(id, method, params) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no response to ${method} within 4s`)), 4000)
      this.waiting.set(id, { resolve: (message) => { clearTimeout(timer); resolve(message) } })
      this.send({ jsonrpc: '2.0', id, method, params })
    })
  }

  notify(method, params) {
    this.send({ jsonrpc: '2.0', method, params })
  }

  close() {
    this.child.kill()
    this.lines.close()
  }
}

async function withBridge({ runtime, env = {} }, run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'dispatch-mcp-'))
  const runtimeFile = path.join(dir, 'runtime.json')
  if (runtime !== undefined) await writeFile(runtimeFile, JSON.stringify(runtime), 'utf8')
  const child = spawn(process.execPath, [MCP_PATH], {
    env: { ...process.env, DSH_DISPATCH_RUNTIME: runtimeFile, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const client = new McpClient(child)
  try {
    await run({ client, runtimeFile, stderr: () => stderr })
  } finally {
    client.close()
    await rm(dir, { recursive: true, force: true })
  }
}

async function withStubPlugin(run) {
  const requests = []
  const server = createServer(async (req, res) => {
    if (req.headers['x-dispatch-token'] !== TOKEN) {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'missing or stale token' }))
      return
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    requests.push(body)
    const send = (value) => {
      if (res.writableEnded || res.destroyed) return
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    if (body.tool === 'dispatch_model') {
      send({ ok: true, text: 'reply from DSH' })
      return
    }
    if (body.tool === 'dispatch_permissions') {
      send({ ok: false, text: 'not allowed here' })
      return
    }
    if (body.tool === 'dispatch_slow') {
      await new Promise(resolve => setTimeout(resolve, 400))
      send({ ok: true, text: 'late reply' })
      return
    }
    send({ ok: false, text: `unknown dispatch tool "${body.tool}"` })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const runtime = { pid: process.pid, port, url: `http://127.0.0.1:${port}/`, token: TOKEN, version: '0.0.0-test', tools: TOOL_SCHEMAS }
  try {
    await run({ runtime, requests })
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

test('initialize negotiates the protocol and advertises tools', async () => {
  await withBridge({ runtime: { url: 'http://127.0.0.1:1/', token: 't', tools: [] } }, async ({ client }) => {
    const response = await client.request(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' } })
    assert.equal(response.result.protocolVersion, '2025-03-26')
    assert.deepEqual(response.result.capabilities, { tools: {} })
    assert.equal(response.result.serverInfo.name, 'dsh-dispatch')
    client.notify('notifications/initialized', {})
    const ping = await client.request(2, 'ping', {})
    assert.deepEqual(ping.result, {})
  })
})

test('unknown protocol version falls back to a supported one', async () => {
  await withBridge({ runtime: { url: 'http://127.0.0.1:1/', token: 't', tools: [] } }, async ({ client }) => {
    const response = await client.request(1, 'initialize', { protocolVersion: '1999-01-01', capabilities: {} })
    assert.equal(response.result.protocolVersion, '2024-11-05')
  })
})

test('tools/list mirrors the schema snapshot in the discovery file', async () => {
  await withBridge({ runtime: { url: 'http://127.0.0.1:1/', token: 't', tools: TOOL_SCHEMAS } }, async ({ client }) => {
    const response = await client.request(1, 'tools/list', {})
    assert.deepEqual(response.result.tools.map(tool => tool.name), ['dispatch_model', 'dispatch_permissions'])
    assert.deepEqual(response.result.tools[0].inputSchema, TOOL_SCHEMAS[0].inputSchema)
  })
})

test('tools/call forwards to the plugin and returns its text verbatim', async () => {
  await withStubPlugin(async ({ runtime, requests }) => {
    await withBridge({ runtime }, async ({ client }) => {
      const success = await client.request(1, 'tools/call', { name: 'dispatch_model', arguments: { prompt: 'hi' } })
      assert.equal(success.result.isError, undefined)
      assert.deepEqual(success.result.content, [{ type: 'text', text: 'reply from DSH' }])
      assert.deepEqual(requests[0], { tool: 'dispatch_model', args: { prompt: 'hi' } })

      const refused = await client.request(2, 'tools/call', { name: 'dispatch_permissions', arguments: {} })
      assert.equal(refused.result.isError, true)
      assert.deepEqual(refused.result.content, [{ type: 'text', text: 'not allowed here' }])
    })
  })
})

test('tools/call reports the bridge unavailable when the plugin is not running', async () => {
  await withBridge({ runtime: { url: 'http://127.0.0.1:1/', token: 't', tools: TOOL_SCHEMAS } }, async ({ client }) => {
    const response = await client.request(1, 'tools/call', { name: 'dispatch_model', arguments: {} })
    assert.equal(response.result.isError, true)
    assert.match(response.result.content[0].text, /dsh-dispatch bridge unavailable/)
  })
})

test('missing discovery file yields an empty tool list and an actionable call error', async () => {
  await withBridge({}, async ({ client, runtimeFile }) => {
    const list = await client.request(1, 'tools/list', {})
    assert.deepEqual(list.result, { tools: [] })
    const call = await client.request(2, 'tools/call', { name: 'dispatch_model', arguments: {} })
    assert.equal(call.result.isError, true)
    assert.match(call.result.content[0].text, /dsh-dispatch bridge unavailable/)
    assert.ok(call.result.content[0].text.includes(runtimeFile), 'error names the discovery file path')
  })
})

test('stale token is retried once after re-reading the discovery file', async () => {
  let calls = 0
  const server = createServer(async (req, res) => {
    calls += 1
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    // First attempt sees the old token and refuses; the bridge re-reads the file.
    if (calls === 1) {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'missing or stale token' }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, text: 'second try ok' }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    await withBridge({ runtime: { url: `http://127.0.0.1:${port}/`, token: 't', tools: [] } }, async ({ client }) => {
      const response = await client.request(1, 'tools/call', { name: 'dispatch_model', arguments: {} })
      assert.equal(response.result.content[0].text, 'second try ok')
      assert.equal(calls, 2)
    })
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

test('notifications/cancelled aborts the in-flight call and the server keeps serving', async () => {
  await withStubPlugin(async ({ runtime }) => {
    await withBridge({ runtime }, async ({ client }) => {
      client.send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'dispatch_slow', arguments: {} } })
      await new Promise(resolve => setTimeout(resolve, 50))
      client.notify('notifications/cancelled', { requestId: 7, reason: 'user cancelled' })
      const ping = await client.request(8, 'ping', {})
      assert.deepEqual(ping.result, {})
      await new Promise(resolve => setTimeout(resolve, 500))
      assert.equal(client.received.some(message => message.id === 7), false, 'cancelled request must not be answered')
    })
  })
})

test('malformed JSON-RPC requests get Invalid Request or Invalid params errors instead of silence', async () => {
  await withBridge({ runtime: { url: 'http://127.0.0.1:1/', token: 't', tools: [] } }, async ({ client }) => {
    client.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1 })}\n`)
    client.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 123 })}\n`)
    client.child.stdin.write(`${JSON.stringify([{ jsonrpc: '2.0', id: 3, method: 'ping' }])}\n`)
    client.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 5, arguments: {} } })}\n`)
    client.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'dispatch_model', arguments: 'x' } })}\n`)
    await new Promise(resolve => setTimeout(resolve, 200))
    const byId = id => client.received.find(message => message.id === id)
    assert.equal(byId(1)?.error?.code, -32600)
    assert.equal(byId(2)?.error?.code, -32600)
    assert.equal(byId(4)?.error?.code, -32602)
    assert.equal(byId(5)?.error?.code, -32602)
    assert.ok(client.received.some(message => message.id === null && message.error?.code === -32600), 'batch arrays get Invalid Request with a null id')
  })
})

test('a tools/call still queued when stdin closes never starts a backend call', async () => {
  await withStubPlugin(async ({ runtime, requests }) => {
    await withBridge({ runtime }, async ({ client }) => {
      const exited = new Promise(resolve => client.child.once('exit', () => resolve(true)))
      client.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'dispatch_slow', arguments: {} } }))
      client.child.stdin.end()
      const result = await Promise.race([exited, new Promise(resolve => setTimeout(() => resolve('timeout'), 1500))])
      assert.equal(result, true, 'the bridge must exit promptly after stdin EOF')
      assert.equal(requests.length, 0, 'a queued call must not start after stdin closes')
    })
  })
})

test('a transient half-written discovery file is retried once', async () => {
  await withStubPlugin(async ({ runtime }) => {
    await withBridge({ runtime: { url: 'http://127.0.0.1:1/', token: 't', tools: [] } }, async ({ client, runtimeFile }) => {
      await writeFile(runtimeFile, '{ broken', 'utf8')
      const pending = client.request(1, 'tools/list', {})
      setTimeout(() => { void writeFile(runtimeFile, JSON.stringify(runtime), 'utf8') }, 5)
      const response = await pending
      assert.deepEqual(response.result.tools.map(tool => tool.name), ['dispatch_model', 'dispatch_permissions'])
    })
  })
})

test('unknown methods get a JSON-RPC method-not-found error and bad JSON gets a parse error', async () => {
  await withBridge({ runtime: { url: 'http://127.0.0.1:1/', token: 't', tools: [] } }, async ({ client }) => {
    const unknown = await client.request(1, 'resources/list', {})
    assert.equal(unknown.error.code, -32601)
    client.send({ jsonrpc: '2.0', id: 2, method: 'ping' })
    // malformed frame: raw write
    client.child.stdin.write('{not json}\n')
    await new Promise(resolve => setTimeout(resolve, 100))
    const parseError = client.received.find(message => message.id === null && message.error?.code === -32700)
    assert.ok(parseError, 'parse error frame expected')
  })
})
