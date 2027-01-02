import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { dispatchModelTool } from '../index.js'
import { createPoolState } from '../pool.js'
import { writeStore } from '../store.js'

const configurable = () => [{ provider: 'wb1', settingsNs: 'dsh-connect-workbuddy' }]

async function withStore(run) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-dispatch-cancel-'))
  const previous = process.env.DSH_DISPATCH_STORE
  process.env.DSH_DISPATCH_STORE = join(dir, 'store.json')
  try {
    await writeStore({ pool: [{ provider: 'wb1', model: 'm-1' }] })
    await run()
  } finally {
    if (previous === undefined) delete process.env.DSH_DISPATCH_STORE
    else process.env.DSH_DISPATCH_STORE = previous
    await rm(dir, { recursive: true, force: true })
  }
}

function silentLlm(requests) {
  return {
    listProviders: () => [{ id: 'wb1', name: 'wb1' }],
    listModels: async () => [{ id: 'm-1' }],
    listConfigurableProviders: configurable,
    stream(request) {
      requests.push(request)
      return (async function* () { await new Promise(() => {}) })()
    },
  }
}

test('an outer abort ends a silent stream immediately and is reported as aborted, not timed out', async () => {
  await withStore(async () => {
    const requests = []
    const controller = new AbortController()
    const tool = dispatchModelTool({ llm: silentLlm(requests) }, createPoolState([{ provider: 'wb1', model: 'm-1' }]))
    const started = Date.now()
    const promise = tool.execute({ provider: 'wb1', model: 'm-1', prompt: 'hi', timeout_ms: 1000 }, { signal: controller.signal, agent: { id: 'agent-test' } })
    setTimeout(() => controller.abort(new Error('caller cancelled')), 30)
    await assert.rejects(promise, error => /dispatch aborted by the session/.test(error.message) && /caller cancelled/.test(error.message) && !/timed out/.test(error.message))
    assert.ok(Date.now() - started < 500, 'an abort must not wait for the dispatch timeout')
    assert.equal(requests.length, 1)
  })
})

test('cancelling a job row ends a silent stream at once and settles the row as killed', async () => {
  await withStore(async () => {
    const requests = []
    let handle
    let donePromise
    const registry = {
      start(entry) {
        const value = entry.run({ updateProgress() {}, append() {} })
        handle = value
        donePromise = value.done
        return 'job-1'
      },
      wait() { return new Promise(() => {}) },
    }
    const ctx = {
      llm: silentLlm(requests),
      get: name => (name === 'jobs' ? registry : undefined),
    }
    const tool = dispatchModelTool(ctx, createPoolState([{ provider: 'wb1', model: 'm-1' }]))
    const started = Date.now()
    const promise = tool.execute(
      { provider: 'wb1', model: 'm-1', prompt: 'hi', timeout_ms: 1000 },
      { signal: new AbortController().signal, agent: { id: 'agent-test' }, callId: 'call-1' },
    )
    setTimeout(() => handle.cancel('killed by test'), 30)
    await assert.rejects(promise, /dispatch aborted by the session/)
    assert.ok(Date.now() - started < 500, 'a cancelled row must not wait for the timeout')
    const done = await donePromise
    assert.equal(done.status, 'killed')
    assert.match(done.detail, /killed by test/)
    assert.ok(!/timed out/.test(done.detail))
  })
})

test('a late tool admission that lost the deadline race is disposed when it finally arrives', async () => {
  await withStore(async () => {
    let resolveTools
    let disposed = 0
    const ctx = {
      llm: {
        listProviders: () => [{ id: 'wb1', name: 'wb1' }],
        listModels: async () => [{ id: 'm-1' }],
        listConfigurableProviders: configurable,
        stream() {
          return (async function* () {
            yield { type: 'tool-call-delta', index: 0, id: 'call-1', name: 'read', argumentsDelta: '{}' }
            yield { type: 'finish', reason: { kind: 'tool-call' } }
          })()
        },
      },
      tools: {
        schemas: () => [{ name: 'read' }],
        resolve: () => new Promise(resolve => { resolveTools = resolve }),
        execute: async () => ({ results: [] }),
      },
    }
    const tool = dispatchModelTool(ctx, createPoolState([{ provider: 'wb1', model: 'm-1' }]))
    const promise = tool.execute(
      { provider: 'wb1', model: 'm-1', prompt: 'go', tools: ['read'], timeout_ms: 1000 },
      { signal: new AbortController().signal, agent: { id: 'agent-test' } },
    )
    await assert.rejects(promise, /dispatch timed out after 1000 ms/)
    assert.equal(typeof resolveTools, 'function', 'tools.resolve must have been requested')
    resolveTools({ dispose: () => { disposed += 1 } })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(disposed, 1)
  })
})

test('a pre-aborted signal rejects as aborted without starting the stream', async () => {
  await withStore(async () => {
    const requests = []
    const controller = new AbortController()
    controller.abort(new Error('pre-cancelled'))
    const tool = dispatchModelTool({ llm: silentLlm(requests) }, createPoolState([{ provider: 'wb1', model: 'm-1' }]))
    await assert.rejects(
      tool.execute(
        { provider: 'wb1', model: 'm-1', prompt: 'hi', timeout_ms: 1000 },
        { signal: controller.signal, agent: { id: 'agent-test' } },
      ),
      error => /dispatch aborted by the session/.test(error.message) && /pre-cancelled/.test(error.message) && !/timed out/.test(error.message),
    )
    assert.equal(requests.length, 0, 'a pre-cancelled dispatch must not start a model request')
  })
})

test('a job cancelled as it starts settles as killed without starting the stream', async () => {
  await withStore(async () => {
    const requests = []
    let donePromise
    const registry = {
      start(entry) {
        const value = entry.run({ updateProgress() {}, append() {} })
        donePromise = value.done
        value.cancel('killed before start')
        return 'job-early'
      },
      wait() { return new Promise(() => {}) },
    }
    const ctx = {
      llm: silentLlm(requests),
      get: name => (name === 'jobs' ? registry : undefined),
    }
    const tool = dispatchModelTool(ctx, createPoolState([{ provider: 'wb1', model: 'm-1' }]))
    await assert.rejects(
      tool.execute(
        { provider: 'wb1', model: 'm-1', prompt: 'hi', timeout_ms: 1000 },
        { signal: new AbortController().signal, agent: { id: 'agent-test' }, callId: 'call-1' },
      ),
      /dispatch aborted by the session/,
    )
    const done = await donePromise
    assert.equal(done.status, 'killed')
    assert.match(done.detail, /killed before start/)
    assert.equal(requests.length, 0, 'an already cancelled job must not start a model request')
  })
})