import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildCatalog, dispatchModelTool, resolveProvider } from '../index.js'
import { createPoolState } from '../pool.js'

/**
 * Every case below runs against a fake host: listProviders/listModels/
 * listConfigurableProviders/stream are plain functions, and the pool store lives
 * in a throwaway directory, so no network, account or real provider is involved.
 */
async function withStore(run) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-dispatch-owner-'))
  const previous = process.env.DSH_DISPATCH_STORE
  process.env.DSH_DISPATCH_STORE = join(dir, 'store.json')
  try {
    await run()
  } finally {
    if (previous === undefined) delete process.env.DSH_DISPATCH_STORE
    else process.env.DSH_DISPATCH_STORE = previous
    await rm(dir, { recursive: true, force: true })
  }
}

function fakeCtx({ advertise = {}, configurable = [], reply = 'ok', fail = undefined } = {}) {
  const requests = []
  const ctx = {
    llm: {
      listProviders: () => Object.keys(advertise).map(id => ({ id, name: id })),
      listModels: async id => (advertise[id] ?? []).map(model => ({ id: model })),
      listConfigurableProviders: () => configurable,
      stream(request) {
        requests.push(request)
        return (async function* () {
          if (fail !== undefined) {
            yield { type: 'finish', reason: { kind: 'error', failure: fail } }
            return
          }
          yield { type: 'text-delta', text: reply }
          yield { type: 'finish', reason: { kind: 'ok' } }
        })()
      },
    },
  }
  return { ctx, requests }
}

function fakeThrottle() {
  const calls = { acquire: 0, report: 0, release: 0 }
  return {
    calls,
    view: () => ({ coolingUntil: 0 }),
    async acquire() {
      calls.acquire += 1
      return () => { calls.release += 1 }
    },
    report() { calls.report += 1 },
  }
}

function exec() {
  return { signal: new AbortController().signal, agent: { id: 'agent-test' } }
}

test('a plugin-owned route is dispatched without the pool throttle and carries sessionId/purpose', async () => {
  await withStore(async () => {
    const { ctx, requests } = fakeCtx({
      advertise: { wb1: ['m-1'], plain1: ['m-1'] },
      configurable: [
        { provider: 'wb1', settingsNs: 'dsh-connect-workbuddy', defaultBaseURL: 'http://127.0.0.1:9911' },
        { provider: 'plain1', settingsNs: 'llm-pi-ai', defaultBaseURL: 'https://api.example.com/v1' },
      ],
    })
    const state = createPoolState([
      { provider: 'wb1', model: 'm-1' },
      { provider: 'plain1', model: 'm-1' },
    ])
    const throttle = fakeThrottle()
    const tool = dispatchModelTool(ctx, state, throttle)
    const value = await tool.execute({ provider: 'wb1', model: 'm-1', prompt: 'hi' }, exec())

    assert.equal(throttle.calls.acquire, 0, 'pool acquire must not run for a plugin-owned route')
    assert.equal(throttle.calls.report, 0, 'pool must not record a cooldown for it')
    assert.equal(requests.length, 1)
    assert.equal(typeof requests[0].sessionId, 'string')
    assert.notEqual(requests[0].sessionId, '')
    assert.equal(requests[0].purpose, 'dispatch')
    assert.ok(requests[0].signal instanceof AbortSignal, 'the abort signal still travels')
    assert.equal(value.route_owner, 'plugin')
    assert.equal(value.owner_label, '插件自有')
    assert.equal(value.owner_ns, 'dsh-connect-workbuddy')
    assert.equal(value.reply, 'ok')
  })
})

test('a pool-owned route keeps the throttle and stays annotation-complete', async () => {
  await withStore(async () => {
    const { ctx, requests } = fakeCtx({
      advertise: { plain1: ['m-1'], wb1: ['m-1'] },
      configurable: [
        { provider: 'plain1', settingsNs: 'llm-pi-ai', defaultBaseURL: 'https://api.example.com/v1' },
        { provider: 'wb1', settingsNs: 'dsh-connect-workbuddy', defaultBaseURL: 'http://127.0.0.1:9911' },
      ],
    })
    const state = createPoolState([
      { provider: 'plain1', model: 'm-1' },
      { provider: 'wb1', model: 'm-1' },
    ])
    const throttle = fakeThrottle()
    const tool = dispatchModelTool(ctx, state, throttle)
    const value = await tool.execute({ provider: 'plain1', model: 'm-1', prompt: 'hi' }, exec())

    assert.equal(throttle.calls.acquire, 1)
    assert.equal(throttle.calls.report, 1)
    assert.equal(throttle.calls.release, 1)
    assert.equal(requests[0].sessionId, undefined)
    assert.equal(requests[0].purpose, undefined)
    assert.equal(value.route_owner, 'pool')
    assert.equal(value.owner_label, '号池托管')
    assert.equal(value.owner_ns, undefined)
  })
})

test('an empty model catalog never rejects a plugin-owned route', async () => {
  await withStore(async () => {
    // wb3 advertises nothing at all: a plugin-owned adapter may publish no GUI
    // catalog, and that is not a statement that it cannot serve the model.
    const { ctx, requests } = fakeCtx({
      advertise: { wb3: [] },
      configurable: [{ provider: 'wb3', settingsNs: 'dsh-connect-workbuddy' }],
    })
    const state = createPoolState([{ provider: 'wb3', model: 'only-listed-here' }])
    const throttle = fakeThrottle()
    const tool = dispatchModelTool(ctx, state, throttle)
    const value = await tool.execute({ model: 'only-listed-here', prompt: 'hi' }, exec())

    assert.equal(value.provider, 'wb3')
    assert.equal(throttle.calls.acquire, 0)
    assert.equal(requests.length, 1)
  })
})

test('the enabled red line still refuses a disabled plugin-owned pair', async () => {
  await withStore(async () => {
    const { ctx, requests } = fakeCtx({
      advertise: { wb4: [] },
      configurable: [{ provider: 'wb4', settingsNs: 'dsh-connect-workbuddy' }],
    })
    const state = createPoolState([{ provider: 'wb4', model: 'm-1', enabled: false }])
    const tool = dispatchModelTool(ctx, state, fakeThrottle())

    await assert.rejects(
      () => tool.execute({ provider: 'wb4', model: 'm-1', prompt: 'hi' }, exec()),
      /not enabled in the 号池 settings/,
    )
    assert.equal(requests.length, 0)
  })
})

test('a real rate-limit failure still reaches the caller on a plugin-owned route', async () => {
  await withStore(async () => {
    const { ctx } = fakeCtx({
      advertise: { wb5: ['m-1'] },
      configurable: [{ provider: 'wb5', settingsNs: 'dsh-connect-workbuddy' }],
      fail: { code: 'RATE_LIMITED', message: '429 Too Many Requests' },
    })
    const state = createPoolState([{ provider: 'wb5', model: 'm-1' }])
    const throttle = fakeThrottle()
    const tool = dispatchModelTool(ctx, state, throttle)

    await assert.rejects(
      () => tool.execute({ provider: 'wb5', model: 'm-1', prompt: 'hi' }, exec()),
      /model request failed — RATE_LIMITED: 429 Too Many Requests/,
    )
    // The pool scheduler is waived, not the error: nothing was reported either.
    assert.equal(throttle.calls.acquire, 0)
    assert.equal(throttle.calls.report, 0)
  })
})

test('catalog rows carry the same owner annotation as the dispatch result', async () => {
  await withStore(async () => {
    const { ctx } = fakeCtx({
      advertise: { wb6: ['m-1'], plain6: ['m-1'] },
      configurable: [
        { provider: 'wb6', settingsNs: 'dsh-connect-workbuddy', defaultBaseURL: 'http://127.0.0.1:9911' },
        { provider: 'plain6', settingsNs: 'dsh-llm-pi-ai' },
      ],
    })
    const catalog = await buildCatalog(ctx)
    const wb = catalog.providers.find(entry => entry.provider === 'wb6')
    const plain = catalog.providers.find(entry => entry.provider === 'plain6')

    assert.equal(wb.route_owner, 'plugin')
    assert.equal(wb.owner_label, '插件自有')
    assert.equal(wb.owner_ns, 'dsh-connect-workbuddy')
    assert.equal(wb.models[0].route_owner, 'plugin')
    assert.equal(plain.route_owner, 'pool')
    assert.equal(plain.models[0].route_owner, 'pool')
  })
})

test('a host without listConfigurableProviders is byte-for-byte the old behaviour', async () => {
  await withStore(async () => {
    const { ctx, requests } = fakeCtx({ advertise: { wb7: ['m-1'] } })
    ctx.llm.listConfigurableProviders = undefined
    const state = createPoolState([{ provider: 'wb7', model: 'm-1' }])
    const throttle = fakeThrottle()
    const tool = dispatchModelTool(ctx, state, throttle)
    const value = await tool.execute({ provider: 'wb7', model: 'm-1', prompt: 'hi' }, exec())
    const catalog = await buildCatalog(ctx)

    // No descriptor service: routed like before (throttle + no session fields),
    // and nothing claims an owner.
    assert.equal(throttle.calls.acquire, 1)
    assert.equal(requests[0].sessionId, undefined)
    assert.equal(requests[0].purpose, undefined)
    assert.equal(value.route_owner, undefined)
    assert.equal(value.owner_label, undefined)
    assert.equal(catalog.providers[0].route_owner, undefined)
  })
})

test('the sessionId stays identical across the rounds of one dispatch', async () => {
  await withStore(async () => {
    const requests = []
    const ctx = {
      llm: {
        listProviders: () => [{ id: 'wb8', name: 'wb8' }],
        listModels: async () => [{ id: 'm-1' }],
        listConfigurableProviders: () => [{ provider: 'wb8', settingsNs: 'dsh-connect-workbuddy' }],
        stream(request) {
          requests.push(request)
          const round = requests.length
          return (async function* () {
            if (round === 1) {
              yield { type: 'tool-call-delta', index: 0, id: 'call-1', name: 'read', argumentsDelta: '{}' }
              yield { type: 'finish', reason: { kind: 'tool-call' } }
              return
            }
            yield { type: 'text-delta', text: 'done' }
            yield { type: 'finish', reason: { kind: 'ok' } }
          })()
        },
      },
      tools: {
        schemas: () => [{ name: 'read', description: 'read a file', parameters: { type: 'object', properties: {} } }],
        resolve: async () => undefined,
        execute: async () => ({ results: [{ callId: 'call-1', result: { content: [{ type: 'text', text: 'ok' }], isError: false } }] }),
      },
    }
    const state = createPoolState([{ provider: 'wb8', model: 'm-1' }])
    const throttle = fakeThrottle()
    const tool = dispatchModelTool(ctx, state, throttle)
    const value = await tool.execute({ provider: 'wb8', model: 'm-1', prompt: 'go', tools: ['read'], max_steps: 3 }, exec())

    assert.equal(requests.length, 2)
    assert.equal(requests[0].purpose, 'dispatch')
    assert.equal(requests[1].purpose, 'dispatch')
    assert.equal(typeof requests[0].sessionId, 'string')
    assert.equal(requests[0].sessionId, requests[1].sessionId, 'affinity id must not change between rounds')
    assert.equal(throttle.calls.acquire, 0)
    assert.equal(value.reply, 'done')
    assert.equal(value.steps, 2)
  })
})

test('auto-selection ignores a stale pool cooldown on a plugin-owned route', async () => {
  const ctx = {
    llm: {
      listProviders: () => [{ id: 'wb9', name: 'wb9' }],
      listModels: async () => [{ id: 'm-9' }],
      listConfigurableProviders: () => [{ provider: 'wb9', settingsNs: 'dsh-connect-workbuddy' }],
    },
  }
  const state = createPoolState([{ provider: 'wb9', model: 'm-9' }])
  // A window recorded before the route became plugin-owned must not hide it.
  const throttle = { view: () => ({ coolingUntil: Date.now() + 60_000 }), acquire: async () => () => {}, report() {} }
  const provider = await resolveProvider(ctx, state, 'm-9', throttle)
  assert.equal(provider, 'wb9')
})

test('a pool-owned route still honours its cooldown', async () => {
  const ctx = {
    llm: {
      listProviders: () => [{ id: 'pi1', name: 'pi1' }],
      listModels: async () => [{ id: 'm-9' }],
      listConfigurableProviders: () => [{ provider: 'pi1', settingsNs: 'llm-pi-ai' }],
    },
  }
  const state = createPoolState([{ provider: 'pi1', model: 'm-9' }])
  const throttle = { view: () => ({ coolingUntil: Date.now() + 60_000 }), acquire: async () => () => {}, report() {} }
  // Only the cooling station serves it: the pool keeps it as the cooling fallback.
  assert.equal(await resolveProvider(ctx, state, 'm-9', throttle), 'pi1')
  assert.equal(ctx.llm.listProviders().length, 1)
})

test('a plugin-owned route serves a model id its catalog does not list', async () => {
  // The host's core routing accepts unlisted ids; the GUI catalog is a picker.
  const ctx = {
    llm: {
      listProviders: () => [{ id: 'wb7', name: 'wb7' }],
      listModels: async () => [{ id: 'only-announced' }],
      listConfigurableProviders: () => [{ provider: 'wb7', settingsNs: 'dsh-connect-workbuddy' }],
    },
  }
  const state = createPoolState([{ provider: 'wb7', model: 'private-id' }])
  assert.equal(await resolveProvider(ctx, state, 'private-id', undefined), 'wb7')
})

test('a pool-owned route still refuses a model id it does not advertise', async () => {
  const ctx = {
    llm: {
      listProviders: () => [{ id: 'pi2', name: 'pi2' }],
      listModels: async () => [{ id: 'only-announced' }],
      listConfigurableProviders: () => [{ provider: 'pi2', settingsNs: 'llm-pi-ai' }],
    },
  }
  const state = createPoolState([{ provider: 'pi2', model: 'private-id' }])
  await assert.rejects(
    () => resolveProvider(ctx, state, 'private-id', undefined),
    /no configured route serves model "private-id"/,
  )
})
