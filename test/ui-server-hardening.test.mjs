import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startUiServer } from '../ui/server.js'

function memoryStore(initial = {}) {
  const data = {
    pool: [], ui: { autoOpen: true, port: 8791 }, notes: {}, pricing: {}, speed: {},
    throttle: { concurrency: 2, rpm: 30 }, toolAllow: [], routePolicy: {},
    cli: { enabled: false, command: 'dsh', profile: 'headless', providers: {} },
    ...structuredClone(initial),
  }
  return {
    data,
    async read() { return structuredClone(data) },
    async write(patch) {
      if (patch.pool !== undefined) data.pool = structuredClone(patch.pool)
      if (patch.ui !== undefined) data.ui = { ...data.ui, ...patch.ui }
      if (patch.throttle !== undefined) data.throttle = structuredClone(patch.throttle)
      if (patch.toolAllow !== undefined) data.toolAllow = [...patch.toolAllow]
      if (patch.cli !== undefined) data.cli = { ...data.cli, ...patch.cli, providers: data.cli.providers }
      return structuredClone(data)
    },
    async updateNote() { return structuredClone(data) },
    async updatePricing() { return structuredClone(data) },
    async updateSpeed() { return structuredClone(data) },
    async updateRouteOwner() { return structuredClone(data) },
  }
}

async function withServer(store, run, options = {}) {
  const state = { entries: structuredClone(store.data.pool) }
  const server = await startUiServer({
    store,
    state,
    catalog: async () => ({ providers: [] }),
    preferredPort: 0,
    ...options,
  })
  const base = `http://127.0.0.1:${server.port}`
  try {
    const html = await (await fetch(`${base}/`)).text()
    const token = /const TOKEN = '([0-9a-f]+)'/.exec(html)[1]
    const call = (path, init = {}) => fetch(`${base}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', 'x-dispatch-token': token, ...(init.headers ?? {}) },
    })
    await run({ store, call, state })
  } finally {
    await server.close()
  }
}

test('PUT /api/pool rejects malformed rows instead of clearing or shrinking the pool', async () => {
  const original = [
    { provider: 'p1', model: 'm1', enabled: true },
    { provider: 'p2', model: 'm2', enabled: false },
  ]
  const store = memoryStore({ pool: original })
  await withServer(store, async ({ store, call, state }) => {
    const bad = [
      [{}],
      ['x'],
      [{ provider: 'p1' }],
      [{ provider: 123, model: 'm1' }],
      [{ provider: 'p1', model: 'm1', enabled: 'yes' }],
      [{ provider: 'p1', model: 'm1' }, { provider: 'p1', model: 'm1' }],
    ]
    for (const entries of bad) {
      const response = await call('/api/pool', { method: 'PUT', body: JSON.stringify({ entries }) })
      assert.equal(response.status, 400, `entries=${JSON.stringify(entries)} must be refused`)
      await response.json()
      assert.deepEqual(store.data.pool, original, 'a refused pool save must leave the store unchanged')
      assert.deepEqual(state.entries, original)
    }
    const good = await call('/api/pool', {
      method: 'PUT',
      body: JSON.stringify({ entries: [{ provider: ' p3 ', model: ' m3 ', enabled: true }] }),
    })
    assert.equal(good.status, 200)
    assert.deepEqual(store.data.pool, [{ provider: 'p3', model: 'm3', enabled: true }])
    assert.deepEqual(state.entries, [{ provider: 'p3', model: 'm3', enabled: true }])
  })
})

test('concurrent partial settings saves keep both fields', async () => {
  const base = memoryStore({ ui: { autoOpen: true, port: 18080 } })
  let reads = 0
  let releaseReads
  const bothRead = new Promise(resolve => { releaseReads = resolve })
  const store = {
    ...base,
    async read() {
      const snapshot = await base.read()
      reads += 1
      if (reads === 2) releaseReads()
      await bothRead
      return snapshot
    },
  }
  await withServer(store, async ({ store, call }) => {
    const [first, second] = await Promise.all([
      call('/api/settings', { method: 'PUT', body: JSON.stringify({ autoOpen: false }) }),
      call('/api/settings', { method: 'PUT', body: JSON.stringify({ port: 9000 }) }),
    ])
    assert.deepEqual([first.status, second.status], [200, 200])
    await first.json()
    await second.json()
    assert.deepEqual(store.data.ui, { autoOpen: false, port: 9000 })
  })
})

test('restartRequired tracks a changed persisted port, not a runtime port fallback', async () => {
  const store = memoryStore({ ui: { autoOpen: true, port: 8791 } })
  await withServer(store, async ({ store, call }) => {
    const unchanged = await call('/api/settings', { method: 'PUT', body: JSON.stringify({ port: 8791, autoOpen: false }) })
    assert.equal(unchanged.status, 200)
    assert.equal((await unchanged.json()).restartRequired, false)
    assert.deepEqual(store.data.ui, { autoOpen: false, port: 8791 })
    const changed = await call('/api/settings', { method: 'PUT', body: JSON.stringify({ port: 9001 }) })
    assert.equal(changed.status, 200)
    assert.equal((await changed.json()).restartRequired, true)
    assert.equal(store.data.ui.port, 9001)
  })
})

test('PUT /api/settings rejects non-string toolAllow entries and all-blank lists without weakening the allowlist', async () => {
  const store = memoryStore({ toolAllow: ['read', 'grep'] })
  await withServer(store, async ({ store, call }) => {
    for (const toolAllow of [[123], ['read', 5], ['', '  '], [true]]) {
      const response = await call('/api/settings', { method: 'PUT', body: JSON.stringify({ toolAllow }) })
      assert.equal(response.status, 400, `toolAllow=${JSON.stringify(toolAllow)} must be refused`)
      await response.json()
      assert.deepEqual(store.data.toolAllow, ['read', 'grep'])
    }
    const saved = await call('/api/settings', { method: 'PUT', body: JSON.stringify({ toolAllow: [' read ', 'grep', '', 'read'] }) })
    assert.equal(saved.status, 200)
    assert.deepEqual((await saved.json()).toolAllow, ['read', 'grep'])
    const cleared = await call('/api/settings', { method: 'PUT', body: JSON.stringify({ toolAllow: [] }) })
    assert.equal(cleared.status, 200)
    assert.deepEqual((await cleared.json()).toolAllow, [])
  })
})