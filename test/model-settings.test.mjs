import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createModelAdmin, MODEL_DESCRIPTION_LIMIT, MODEL_NAME_LIMIT } from '../lib/model-settings.js'

const deepseekDescriptor = {
  ns: 'llm-deepseek',
  revision: 7,
  value: {
    models: [
      { id: 'deepseek-chat', name: 'DeepSeek Chat' },
      { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', description: '推理模型' },
    ],
  },
}

const piDescriptor = {
  ns: 'llm-pi-ai',
  revision: 3,
  value: {
    providers: {
      zzz6782: { models: [{ id: 'claude-opus-5-5', name: 'Opus' }] },
    },
  },
}

function fakeContext({ descriptors = [deepseekDescriptor, piDescriptor], pool = [] } = {}) {
  const calls = []
  const ctx = {
    settings: {
      describe: async () => descriptors,
      mutate: async (...args) => {
        calls.push(args)
        return { ...descriptors.find((row) => row.ns === args[0]), revision: args[2] + 1 }
      },
    },
    llm: {
      listConfigurableProviders: () => [
        { provider: 'deepseek', settingsNs: 'llm-deepseek' },
        { provider: 'zzz6782', settingsNs: 'llm-pi-ai' },
      ],
      listProviders: () => [
        { id: 'deepseek', name: 'DeepSeek 官方' },
        { id: 'zzz6782', name: '中转站二' },
      ],
    },
  }
  return { ctx, calls, admin: createModelAdmin(ctx, { readPool: () => ({ pool }) }) }
}

test('list projects both array and dict model shapes with pool state', async () => {
  const pool = [
    { provider: 'deepseek', model: 'deepseek-chat', enabled: true },
    { provider: 'zzz6782', model: 'claude-opus-5-5', enabled: false },
  ]
  const { admin } = fakeContext({ pool })
  const view = await admin.list()
  assert.equal(view.routes.length, 2)
  const deepseek = view.routes.find((route) => route.provider === 'deepseek')
  assert.equal(deepseek.name, 'DeepSeek 官方')
  assert.equal(deepseek.source, 'settings')
  assert.deepEqual(deepseek.models.map((model) => model.id), ['deepseek-chat', 'deepseek-reasoner'])
  assert.equal(deepseek.models[0].enabled, true)
  assert.equal(deepseek.models[1].enabled, false)
  assert.equal(deepseek.models[0].editable, true)
  const relay = view.routes.find((route) => route.provider === 'zzz6782')
  assert.equal(relay.name, '中转站二')
  assert.equal(relay.models[0].name, 'Opus')
  assert.equal(relay.models[0].enabled, false)
})

test('save mutates the resolved namespace with revision and optional fields', async () => {
  const { admin, calls } = fakeContext()
  const result = await admin.save({ provider: 'deepseek', model: 'deepseek-chat', name: 'Chat', description: '日常对话' })
  assert.deepEqual({ ...result, revision: Number.isInteger(result.revision) ? 'int' : result.revision }, { ok: true, provider: 'deepseek', model: 'deepseek-chat', ns: 'llm-deepseek', revision: 'int' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], 'llm-deepseek')
  assert.equal(calls[0][2], 7)
  assert.deepEqual(calls[0][1], [
    { op: 'set', path: ['models'], value: [
      { id: 'deepseek-chat', name: 'Chat', description: '日常对话' },
      { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', description: '推理模型' },
    ] },
  ])
})

test('save writes into provider dict for pi-ai routes', async () => {
  const { admin, calls } = fakeContext()
  await admin.save({ provider: 'zzz6782', model: 'claude-opus-5-5', name: '' })
  assert.equal(calls[0][0], 'llm-pi-ai')
  const ops = calls[0][1]
  assert.equal(ops.length, 1)
  assert.deepEqual(ops[0].path, ['providers', 'zzz6782', 'models'])
  assert.deepEqual(ops[0].value, [{ id: 'claude-opus-5-5' }])
})

test('save rejects invalid input before touching settings', async () => {
  const { admin, calls } = fakeContext()
  await assert.rejects(() => admin.save({ provider: '', model: 'x' }), { statusCode: 400 })
  await assert.rejects(() => admin.save({ provider: 'deepseek', model: '' }), { statusCode: 400 })
  await assert.rejects(() => admin.save({ provider: 'deepseek', model: 'x', name: 'n'.repeat(MODEL_NAME_LIMIT + 1) }), { statusCode: 400 })
  await assert.rejects(() => admin.save({ provider: 'deepseek', model: 'x', description: 'd'.repeat(MODEL_DESCRIPTION_LIMIT + 1) }), { statusCode: 400 })
  assert.equal(calls.length, 0)
})

test('save reports 404 when the provider has no settings namespace', async () => {
  const { admin } = fakeContext()
  await assert.rejects(
    () => admin.save({ provider: 'ghost', model: 'x' }),
    { statusCode: 404 },
  )
})

test('save maps SETTINGS_CONFLICT to 409', async () => {
  const { ctx, admin } = fakeContext()
  ctx.settings.mutate = async () => {
    const error = new Error('设置已被改动，请重新读取后再保存')
    error.name = 'SettingsConflictError'
    throw error
  }
  await assert.rejects(
    () => admin.save({ provider: 'deepseek', model: 'deepseek-chat', name: 'X' }),
    { statusCode: 409 },
  )
})

test('list exposes a settings row that is missing from the provider catalog', async () => {
  const { admin } = fakeContext({
    descriptors: [{ ns: 'llm-orphan', revision: 1, value: { models: [{ id: 'only-model' }] } }],
  })
  const view = await admin.list()
  assert.equal(view.routes.length, 1)
  assert.equal(view.routes[0].provider, 'orphan')
  assert.equal(view.routes[0].source, 'settings')
  assert.equal(view.routes[0].writable, true)
})

test('one namespace backs several routes without borrowing another route models', async () => {
  const descriptors = [{
    ns: 'llm-pi-ai',
    revision: 3,
    value: {
      providers: {
        alpha: { models: [{ id: 'm-1', name: 'A1' }] },
        beta: { models: [{ id: 'm-2', name: 'B2' }] },
      },
    },
  }]
  const { ctx, admin, calls } = fakeContext({ descriptors })
  ctx.llm.listConfigurableProviders = () => [
    { provider: 'alpha', settingsNs: 'llm-pi-ai' },
    { provider: 'beta', settingsNs: 'llm-pi-ai' },
    { provider: 'gamma', settingsNs: 'llm-pi-ai' },
  ]
  ctx.llm.listProviders = () => [
    { id: 'alpha', name: '站点甲' },
    { id: 'beta', name: '站点乙' },
  ]
  const view = await admin.list()
  const byProvider = new Map(view.routes.map((route) => [route.provider, route]))
  assert.deepEqual(byProvider.get('alpha').models.map((model) => model.id), ['m-1'])
  assert.deepEqual(byProvider.get('beta').models.map((model) => model.id), ['m-2'])
  // gamma has no dict key, so it must not inherit alpha's or beta's rows.
  assert.equal(byProvider.get('gamma'), undefined)

  await admin.save({ provider: 'beta', model: 'm-2', name: 'B2x' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], 'llm-pi-ai')
  assert.deepEqual(calls[0][1], [{
    op: 'set',
    path: ['providers', 'beta', 'models'],
    value: [{ id: 'm-2', name: 'B2x' }],
  }])
})

test('save refuses a model that lives on another route of the same namespace', async () => {
  const descriptors = [{
    ns: 'llm-pi-ai',
    revision: 3,
    value: { providers: { alpha: { models: [{ id: 'm-1' }] } } },
  }]
  const { ctx, admin, calls } = fakeContext({ descriptors })
  ctx.llm.listConfigurableProviders = () => [
    { provider: 'alpha', settingsNs: 'llm-pi-ai' },
    { provider: 'beta', settingsNs: 'llm-pi-ai' },
  ]
  await assert.rejects(
    () => admin.save({ provider: 'beta', model: 'm-1', name: 'X' }),
    { statusCode: 404 },
  )
  assert.equal(calls.length, 0)
})

test('save resolves dict-only routes and uses the editor revision', async () => {
  const descriptors = [{
    ns: 'llm-pi-ai',
    revision: 5,
    value: { providers: { ghost: { models: [{ id: 'm-1', name: 'M1' }] } } },
  }]
  const { ctx, admin, calls } = fakeContext({ descriptors })
  // No configurable-provider descriptors: the route is discovered from the dict.
  ctx.llm.listConfigurableProviders = () => []
  const view = await admin.list()
  const route = view.routes.find((item) => item.provider === 'ghost')
  assert.equal(route.revision, 5)
  assert.equal(route.writable, true)

  const saved = await admin.save({ provider: 'ghost', model: 'm-1', name: 'G', revision: route.revision })
  assert.equal(saved.revision, 6)
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], 'llm-pi-ai')
  assert.equal(calls[0][2], 5)
  assert.deepEqual(calls[0][1][0].path, ['providers', 'ghost', 'models'])
})

test('save maps a stale editor revision to 409', async () => {
  const descriptors = [{ ns: 'llm-deepseek', revision: 9, value: { models: [{ id: 'a' }] } }]
  const { ctx, admin } = fakeContext({ descriptors })
  ctx.settings.mutate = async (ns, ops, revision) => {
    if (revision !== 9) {
      const error = new Error('设置已被改动，请重新读取后再保存')
      error.name = 'SettingsConflictError'
      throw error
    }
    return { ns, revision: revision + 1 }
  }
  await assert.rejects(
    () => admin.save({ provider: 'deepseek', model: 'a', name: 'X', revision: 8 }),
    { statusCode: 409 },
  )
})

test('list and save use a settings service captured after plugin load', async () => {
  const { ctx, calls } = fakeContext()
  const capturedSettings = ctx.settings
  const lateCtx = {
    llm: ctx.llm,
    settings: undefined,
  }
  let captured
  const admin = createModelAdmin(lateCtx, {
    readPool: () => ({ pool: [] }),
    getSettings: () => captured,
  })
  await assert.rejects(() => admin.list(), { statusCode: 503 })
  captured = capturedSettings
  const view = await admin.list()
  assert.equal(view.routes.length, 2)
  const saved = await admin.save({ provider: 'deepseek', model: 'deepseek-chat', name: 'Late', description: 'captured settings' })
  assert.equal(saved.ok, true)
  assert.equal(calls.length, 1)
})

test('list accepts settings supplied through ctx.get as a fallback', async () => {
  const { ctx } = fakeContext()
  const lateCtx = {
    llm: ctx.llm,
    get: (name) => name === 'settings' ? ctx.settings : undefined,
  }
  const admin = createModelAdmin(lateCtx, { readPool: () => ({ pool: [] }) })
  const view = await admin.list()
  assert.equal(view.routes.length, 2)
})

test('injected settings clear on unmount and refresh on remount', async () => {
  const { ctx } = fakeContext()
  const settingsA = ctx.settings
  let callsA = 0
  const countedA = {
    describe: async (...args) => { callsA += 1; return settingsA.describe(...args) },
    mutate: async (...args) => { callsA += 1; return settingsA.mutate(...args) },
  }
  let injectCb
  let disposer
  const injectable = {
    llm: ctx.llm,
    inject: (deps, cb) => {
      assert.deepEqual(deps, ['settings'])
      injectCb = cb
    },
  }
  const admin = createModelAdmin(injectable, { readPool: () => ({ pool: [] }) })
  await assert.rejects(() => admin.list(), { statusCode: 503 })
  const mount = (settings) => {
    injectCb({
      settings,
      effect: (factory) => {
        disposer = factory()
      },
    })
  }
  mount(countedA)
  assert.equal((await admin.list()).routes.length, 2)
  assert.ok(callsA > 0)
  disposer()
  const before = callsA
  await assert.rejects(() => admin.list(), { statusCode: 503 })
  assert.equal(callsA, before)
  const settingsB = {
    describe: async () => [{ ns: 'llm-deepseek', revision: 1, value: { models: [{ id: 'b-only' }] } }],
    mutate: async () => ({ revision: 2 }),
  }
  mount(settingsB)
  const view = await admin.list()
  assert.deepEqual(view.routes.map(route => route.provider), ['deepseek'])
  assert.deepEqual(view.routes[0].models.map(model => model.id), ['b-only'])
})
