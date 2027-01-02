#!/usr/bin/env node
/**
 * WorkBuddy MCP bridge (stdio) for dsh-dispatch.
 *
 * WorkBuddy spawns this process and speaks newline-delimited JSON-RPC 2.0 on
 * stdio. Every tool call is forwarded to the DSH plugin's own loopback endpoint
 * (POST <runtime url>/api/dispatch), which runs the same tool objects DSH
 * sessions use — so routing, the pool throttle, roles and error text are the
 * DSH ones, not a copy. The discovery file written by the plugin supplies the
 * port, the per-process token and a snapshot of the tool schemas.
 *
 * stdout carries protocol frames only; diagnostics go to stderr.
 */

import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'

import { runtimePath } from '../store.js'

const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05']
const DEFAULT_PROTOCOL = '2024-11-05'
const SERVER_NAME = 'dsh-dispatch'

let serverVersion = '0.0.0'
try {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  if (typeof pkg?.version === 'string') serverVersion = pkg.version
} catch {}

/** A bridge-side failure whose message is safe to show to the model verbatim. */
class BridgeError extends Error {}

/** Requests currently running: JSON-RPC id -> AbortController for cancellation. */
const inflight = new Map()
/** Set when the client closed stdin: queued handlers must not start new calls. */
let closing = false

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function replyError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}

function toolResult(text, isError = false) {
  return isError ? { content: [{ type: 'text', text }], isError: true } : { content: [{ type: 'text', text }] }
}

/** Read and shape-check the plugin's discovery file on every call; it is small. */
async function readRuntimeOnce() {
  const file = runtimePath()
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    throw new BridgeError(
      `dsh-dispatch bridge unavailable: cannot read discovery file ${file} (${error?.code ?? error?.message ?? error}). ` +
      'Start DSH and confirm the dsh-dispatch-center plugin is loaded, then retry.',
    )
  }
  let record
  try {
    record = JSON.parse(raw)
  } catch {
    throw new BridgeError(`dsh-dispatch bridge unavailable: discovery file ${file} is not valid JSON. Restart DSH so the plugin rewrites it.`)
  }
  if (typeof record?.url !== 'string' || typeof record?.token !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+\/$/.test(record.url)) {
    throw new BridgeError(`dsh-dispatch bridge unavailable: discovery file ${file} is missing url/token. Restart DSH so the plugin rewrites it.`)
  }
  return record
}

async function readRuntime() {
  try {
    return await readRuntimeOnce()
  } catch (firstError) {
    // The plugin now replaces the file atomically; one short retry still
    // absorbs catching a reload between unlink and publish.
    await new Promise(resolve => setTimeout(resolve, 25))
    try {
      return await readRuntimeOnce()
    } catch {
      throw firstError
    }
  }
}

/**
 * Forward one tool call to the plugin. A 403 means the DSH process was
 * reloaded between our read and the request, so re-read the file once.
 */
async function callTool(name, args, signal) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const record = await readRuntime()
    let response
    try {
      response = await fetch(`${record.url}api/dispatch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-dispatch-token': record.token },
        body: JSON.stringify({ tool: name, args }),
        signal,
      })
    } catch (error) {
      if (signal?.aborted) throw error
      throw new BridgeError(
        `dsh-dispatch bridge unavailable: cannot reach the DSH plugin at ${record.url} (${error?.cause?.code ?? error?.message ?? error}). ` +
        'Start DSH and confirm the dsh-dispatch-center plugin is loaded, then retry.',
      )
    }
    if (response.status === 403 && attempt === 0) continue
    let body
    try {
      body = await response.json()
    } catch {
      throw new BridgeError(`dsh-dispatch bridge returned a non-JSON response (HTTP ${response.status}).`)
    }
    if (response.status === 403) {
      throw new BridgeError('dsh-dispatch bridge rejected the request: the plugin token changed. Restart this MCP server (or DSH) and retry.')
    }
    if (response.status !== 200 || body === null || typeof body !== 'object') {
      throw new BridgeError(String(body?.error ?? `dsh-dispatch bridge returned HTTP ${response.status}.`))
    }
    return body
  }
  throw new BridgeError('dsh-dispatch bridge unavailable: repeated token rejection. Restart DSH and retry.')
}

async function listTools() {
  let record
  try {
    record = await readRuntime()
  } catch {
    // The plugin is not running (yet). An empty list keeps the server usable;
    // tools/call explains what to start, and a reconnect re-reads the file.
    return { tools: [] }
  }
  const tools = Array.isArray(record.tools) ? record.tools : []
  return {
    tools: tools
      .filter(tool => tool !== null && typeof tool === 'object' && typeof tool.name === 'string')
      .map(tool => ({
        name: tool.name,
        description: typeof tool.description === 'string' ? tool.description : '',
        inputSchema: tool.inputSchema !== null && typeof tool.inputSchema === 'object'
          ? tool.inputSchema
          : { type: 'object', properties: {} },
      })),
  }
}

async function runToolCall(id, params) {
  if (closing) return
  const name = typeof params?.name === 'string' ? params.name : ''
  const rawArgs = params?.arguments
  const args = rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {}
  const controller = new AbortController()
  inflight.set(id, controller)
  try {
    const body = await callTool(name, args, controller.signal)
    if (controller.signal.aborted) return
    if (body.ok === true) {
      reply(id, toolResult(typeof body.text === 'string' ? body.text : JSON.stringify(body.text ?? null, null, 2)))
      return
    }
    const failure = typeof body.text === 'string' ? body.text : String(body.error ?? 'dispatch failed')
    reply(id, toolResult(failure, true))
  } catch (error) {
    if (controller.signal.aborted) return
    reply(id, toolResult(String(error?.message ?? error), true))
  } finally {
    inflight.delete(id)
  }
}

async function handleMessage(message) {
  if (closing) return
  const isObject = message !== null && typeof message === 'object' && !Array.isArray(message)
  const isRequest = isObject && Object.hasOwn(message, 'id') && message.id !== undefined
  if (!isObject || typeof message.method !== 'string' || message.method === '') {
    send({ jsonrpc: '2.0', id: isRequest ? message.id : null, error: { code: -32600, message: 'Invalid Request' } })
    return
  }
  const method = message.method
  if (method === 'notifications/cancelled') {
    const controller = inflight.get(message.params?.requestId)
    if (controller !== undefined) controller.abort(new Error('cancelled by client'))
    return
  }
  if (!isRequest) return
  const id = message.id
  const params = message.params !== null && typeof message.params === 'object' ? message.params : {}
  if (method === 'initialize') {
    const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : ''
    reply(id, {
      protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : DEFAULT_PROTOCOL,
      capabilities: { tools: {} },
      serverInfo: { name: SERVER_NAME, version: serverVersion },
      instructions: 'Dispatch tools run inside the running DSH host through the dsh-dispatch-center plugin; results mirror a DSH session. Start DSH with the plugin loaded before calling them.',
    })
    return
  }
  if (method === 'ping') {
    reply(id, {})
    return
  }
  if (method === 'tools/list') {
    try {
      reply(id, await listTools())
    } catch (error) {
      replyError(id, -32603, String(error?.message ?? error))
    }
    return
  }
  if (method === 'tools/call') {
    if (typeof params?.name !== 'string' || params.name.trim() === '') {
      replyError(id, -32602, 'Invalid params: name must be a non-empty string')
      return
    }
    const rawArguments = params?.arguments
    if (rawArguments !== undefined && (rawArguments === null || typeof rawArguments !== 'object' || Array.isArray(rawArguments))) {
      replyError(id, -32602, 'Invalid params: arguments must be an object')
      return
    }
    await runToolCall(id, params)
    return
  }
  replyError(id, -32601, `Method not found: ${method}`)
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
/** Messages waiting to start, and handlers already running. */
const pending = new Set()
lines.on('line', (line) => {
  const text = line.trim()
  if (text === '') return
  let message
  try {
    message = JSON.parse(text)
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
    return
  }
  // Start each message without blocking the next one: one slow tool call must
  // not hold up later requests or a cancellation notification.
  const handle = Promise.resolve().then(() => handleMessage(message)).catch(() => {})
  pending.add(handle)
  void handle.finally(() => { pending.delete(handle) })
})
lines.on('close', () => {
  closing = true
  for (const controller of inflight.values()) controller.abort(new Error('client closed the connection'))
  // Wait for the aborted handlers to settle so no late frame is lost.
  void Promise.allSettled([...pending]).then(() => process.exit(0))
})
