import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startUiServer } from '../ui/server.js'
import { sanitizeThrottle } from '../store.js'

/** In-memory stand-in for store.js; only read/write are exercised here. */
function memoryStore() {
  const data = { pool: [], ui: { autoOpen: true, port: 8791 }, notes: {}, throttle: { concurrency: 2, rpm: 30 } }
  return {
    data,
    async read() {
      return structuredClone(data)
    },
    async write(patch) {
      Object.assign(data, structuredClone(patch))
      return structuredClone(data)
    },
    async updateNote() {
      return structuredClone(data)
    },
  }
}

function fakeThrottle() {
  const limits = []
  return {
    limits,
    viewAll: () => ({ 'station-a': { inflight: 1, queue: 0, rpmUsed: 2, rpm: 30, concurrency: 2, coolingUntil: 0, consecutiveFailures: 0 } }),
    setLimits(next) {
      limits.push(next)
    },
  }
}

async function withServer(run) {
  const store = memoryStore()
  const throttle = fakeThrottle()
  const server = await startUiServer({ store, state: { entries: [] }, catalog: async () => ({ providers: [] }), preferredPort: 0, throttle })
  const base = `http://127.0.0.1:${server.port}`
  try {
    const html = await (await fetch(`${base}/`)).text()
    const token = /const TOKEN = '([0-9a-f]+)'/.exec(html)[1]
    const call = (path, init = {}) => fetch(`${base}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', 'x-dispatch-token': token, ...(init.headers ?? {}) },
    })
    await run({ store, throttle, call })
  } finally {
    await server.close()
  }
}

test('GET /api/state exposes throttle settings and the live view', async () => {
  await withServer(async ({ call }) => {
    const data = await (await call('/api/state')).json()
    assert.deepEqual(data.throttle, { concurrency: 2, rpm: 30 })
    assert.equal(data.throttleView['station-a'].rpmUsed, 2)
  })
})

test('PUT /api/settings persists throttle and applies it live', async () => {
  await withServer(async ({ store, throttle, call }) => {
    const saved = await call('/api/settings', { method: 'PUT', body: JSON.stringify({ throttle: { concurrency: 4, rpm: 120 } }) })
    assert.equal(saved.status, 200)
    assert.deepEqual((await saved.json()).throttle, { concurrency: 4, rpm: 120 })
    assert.deepEqual(store.data.throttle, { concurrency: 4, rpm: 120 })
    assert.deepEqual(throttle.limits, [{ concurrency: 4, rpm: 120 }])
  })
})

test('PUT /api/settings rejects out-of-range throttle values without writing', async () => {
  await withServer(async ({ store, call }) => {
    for (const throttle of [{ concurrency: 0, rpm: 30 }, { concurrency: 2, rpm: 0 }, { concurrency: 65, rpm: 30 }, { concurrency: 2, rpm: 6001 }]) {
      const response = await call('/api/settings', { method: 'PUT', body: JSON.stringify({ throttle }) })
      assert.equal(response.status, 400)
    }
    assert.deepEqual(store.data.throttle, { concurrency: 2, rpm: 30 })
  })
})

test('sanitizeThrottle falls back on broken values and keeps valid ones', () => {
  assert.deepEqual(sanitizeThrottle(undefined), { concurrency: 2, rpm: 30 })
  assert.deepEqual(sanitizeThrottle({ concurrency: 8, rpm: 90 }), { concurrency: 8, rpm: 90 })
  assert.deepEqual(sanitizeThrottle({ concurrency: 0, rpm: 'x' }), { concurrency: 2, rpm: 30 })
  assert.deepEqual(sanitizeThrottle({ concurrency: 1.5, rpm: 9000 }), { concurrency: 2, rpm: 30 })
})
