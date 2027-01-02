import assert from 'node:assert/strict'
import { test } from 'node:test'

import { stationKey } from '../pool.js'
import { sanitizePricing, sanitizeSpeed } from '../store.js'
import { startUiServer } from '../ui/server.js'

/** In-memory stand-in for store.js: pricing and speed live beside notes. */
function memoryStore() {
  const data = { pool: [], ui: { autoOpen: true, port: 8791 }, notes: {}, pricing: {}, speed: {}, throttle: { concurrency: 2, rpm: 30 } }
  // Same addressing rule as the real store: a provider names one station, its
  // absence fans out over every station of that model.
  const keysOf = (target) => {
    const model = typeof target === 'string' ? target : String(target.model ?? '')
    const provider = typeof target === 'string' ? '' : String(target.provider ?? '')
    if (provider !== '') {
      const key = stationKey(provider, model)
      const known = data.pool.some(entry => stationKey(entry.provider, entry.model) === key)
      if (!known) throw new Error('needs a station (provider + model) present in the pool')
      return [key]
    }
    return data.pool.filter(entry => entry.model === model).map(entry => stationKey(entry.provider, entry.model))
  }
  return {
    data,
    async read() {
      return structuredClone(data)
    },
    async write(patch) {
      Object.assign(data, structuredClone(patch))
      return structuredClone(data)
    },
    async updateNote(model, text) {
      if (text === null || text === '') delete data.notes[model]
      else data.notes[model] = text
      return structuredClone(data)
    },
    async updatePricing(target, stars) {
      for (const key of keysOf(target)) {
        if (!(Number.isInteger(stars) && stars >= 1 && stars <= 5)) delete data.pricing[key]
        else data.pricing[key] = stars
      }
      return structuredClone(data)
    },
    async updateSpeed(target, record) {
      for (const key of keysOf(target)) {
        if (record === null) delete data.speed[key]
        else if (record !== undefined) data.speed[key] = { ms: record.ms, at: '2026-12-10T00:00:00.000Z' }
      }
      return structuredClone(data)
    },
  }
}

const POOL = [
  { provider: 'p1', model: 'model-a', enabled: true },
  { provider: 'p2', model: 'model-a', enabled: true },
  { provider: 'p3', model: 'model-b', enabled: true },
]

async function withServer(run, options = {}) {
  const store = memoryStore()
  const state = { entries: structuredClone(POOL) }
  store.data.pool = structuredClone(POOL)
  const server = await startUiServer({
    store,
    state,
    catalog: async () => ({ providers: [] }),
    preferredPort: 0,
    ...options,
  })
  const base = `http://127.0.0.1:${server.port}`
  try {
    const page = await fetch(`${base}/`)
    const html = await page.text()
    const match = /const TOKEN = '([0-9a-f]+)'/.exec(html)
    assert.ok(match, 'page must carry the request token')
    const call = (path, init = {}) => fetch(`${base}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', 'x-dispatch-token': match[1], ...(init.headers ?? {}) },
    })
    await run({ store, call, state })
  } finally {
    await server.close()
  }
}

test('stationKey is the provider/model pair', () => {
  assert.equal(stationKey('zzz678', 'gpt-6.2-sol'), 'zzz678/gpt-6.2-sol')
})

test('sanitizePricing keeps only integer 1..5 ratings', () => {
  assert.deepEqual(
    sanitizePricing({ 'p1/a': 1, 'p1/b': 5, 'p1/c': 0, 'p1/d': 6, 'p1/e': '3', 'p1/f': true, 'p1/g': 2.5, ' p1/h ': 4 }),
    { 'p1/a': 1, 'p1/b': 5, 'p1/h': 4 },
  )
  assert.deepEqual(sanitizePricing(null), {})
  assert.deepEqual(sanitizePricing([1, 2]), {})
  // A key without both halves is not addressable and must not survive.
  assert.deepEqual(sanitizePricing({ '/a': 3, 'p1/': 3, 'p1': 3 }), {})
})

test('sanitizePricing migrates a 0.15.0 model-wide rating to every station', () => {
  const pool = [{ provider: 'p1', model: 'model-a' }, { provider: 'p2', model: 'model-a' }, { provider: 'p3', model: 'model-b' }]
  assert.deepEqual(
    sanitizePricing({ 'model-a': 3, 'model-z': 5 }, pool),
    { 'p1/model-a': 3, 'p2/model-a': 3 },
  )
  // A station key already present wins over the legacy model-wide row.
  assert.deepEqual(
    sanitizePricing({ 'model-a': 3, 'p1/model-a': 5 }, pool),
    { 'p1/model-a': 5, 'p2/model-a': 3 },
  )
})

test('sanitizeSpeed keeps bounded latency samples and fans legacy rows out', () => {
  const pool = [{ provider: 'p1', model: 'model-a' }, { provider: 'p2', model: 'model-a' }]
  assert.deepEqual(
    sanitizeSpeed({
      'p1/model-a': { ms: 321, at: '2026-12-10T00:00:00Z' },
      'p2/model-a': { ms: 0 },
      'p3/model-b': { ms: 600_001 },
      'p4/model-c': { ms: '12' },
      'p5/model-d': null,
      'model-a': { ms: 1500, provider: 'p2' },
    }, pool),
    { 'p1/model-a': { ms: 321, at: '2026-12-10T00:00:00Z' }, 'p2/model-a': { ms: 1500 } },
  )
})

test('GET /api/state exposes pricing and speed tables', async () => {
  await withServer(async ({ call }) => {
    const response = await call('/api/state')
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.deepEqual(body.pricing, {})
    assert.deepEqual(body.speed, {})
  })
})

test('PUT /api/pricing saves a per-station tier and clears it', async () => {
  await withServer(async ({ store, call }) => {
    const saved = await call('/api/pricing', {
      method: 'PUT',
      body: JSON.stringify({ provider: 'p1', model: 'model-a', stars: 3 }),
    })
    assert.equal(saved.status, 200)
    assert.deepEqual((await saved.json()).pricing, { 'p1/model-a': 3 })
    assert.deepEqual(store.data.pricing, { 'p1/model-a': 3 })

    // The sibling station of the same model keeps its own, separate tier.
    const sibling = await call('/api/pricing', {
      method: 'PUT',
      body: JSON.stringify({ provider: 'p2', model: 'model-a', stars: 1 }),
    })
    assert.equal(sibling.status, 200)
    assert.deepEqual(store.data.pricing, { 'p1/model-a': 3, 'p2/model-a': 1 })

    const cleared = await call('/api/pricing', {
      method: 'PUT',
      body: JSON.stringify({ provider: 'p1', model: 'model-a', stars: 0 }),
    })
    assert.equal(cleared.status, 200)
    assert.deepEqual(store.data.pricing, { 'p2/model-a': 1 })

    for (const stars of [6, -1, 2.5, '3']) {
      const rejected = await call('/api/pricing', {
        method: 'PUT',
        body: JSON.stringify({ provider: 'p1', model: 'model-a', stars }),
      })
      assert.equal(rejected.status, 400, `stars=${String(stars)} must be refused`)
    }
  })
})

test('POST /api/speed-test measures the named station only', async () => {
  const seen = []
  await withServer(async ({ store, call }) => {
    const response = await call('/api/speed-test', {
      method: 'POST',
      body: JSON.stringify({ provider: 'p2', model: 'model-a' }),
    })
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.deepEqual(body.speed, { ms: 240, at: '2026-12-10T00:00:00.000Z' })
    assert.equal(body.provider, 'p2')
    assert.deepEqual(store.data.speed, { 'p2/model-a': { ms: 240, at: '2026-12-10T00:00:00.000Z' } })
    assert.deepEqual(seen, [{ model: 'model-a', provider: 'p2' }])
  }, {
    speedTest: async (request) => {
      seen.push(request)
      return { ms: 240, provider: 'p2' }
    },
  })
})

test('speed test failures surface as 502 and are not stored', async () => {
  await withServer(async ({ store, call }) => {
    const response = await call('/api/speed-test', {
      method: 'POST',
      body: JSON.stringify({ provider: 'p9', model: 'model-a' }),
    })
    assert.equal(response.status, 502)
    assert.match((await response.json()).error, /no enabled station/)
    assert.deepEqual(store.data.speed, {})
  }, {
    speedTest: async () => {
      throw new Error('model "model-a" has no enabled station on the pool page')
    },
  })
})

test('speed test is refused when the host provides no probe', async () => {
  await withServer(async ({ call }) => {
    const response = await call('/api/speed-test', {
      method: 'POST',
      body: JSON.stringify({ provider: 'p1', model: 'model-a' }),
    })
    assert.equal(response.status, 503)
  })
})

test('two parallel speed tests of the same model are serialized', async () => {
  let active = 0
  let peak = 0
  await withServer(async ({ call }) => {
    const responses = await Promise.all([
      call('/api/speed-test', { method: 'POST', body: JSON.stringify({ provider: 'p1', model: 'model-a' }) }),
      call('/api/speed-test', { method: 'POST', body: JSON.stringify({ provider: 'p2', model: 'model-a' }) }),
    ])
    assert.deepEqual(responses.map(response => response.status), [200, 200])
    assert.equal(peak, 1, 'same-model probes must not overlap')
  }, {
    speedTest: async ({ provider }) => {
      active += 1
      peak = Math.max(peak, active)
      await new Promise(resolve => setTimeout(resolve, 20))
      active -= 1
      return { ms: 100, provider }
    },
  })
})

test('pricing and speed-test refuse a non-string provider instead of fanning out or picking a station', async () => {
  await withServer(async ({ store, call }) => {
    for (const provider of [123, ['p1'], null, { x: 1 }]) {
      const pricing = await call('/api/pricing', {
        method: 'PUT',
        body: JSON.stringify({ provider, model: 'model-a', stars: 3 }),
      })
      assert.equal(pricing.status, 400, `provider=${JSON.stringify(provider)} must be refused for pricing`)
      await pricing.json()
      const speed = await call('/api/speed-test', {
        method: 'POST',
        body: JSON.stringify({ provider, model: 'model-a' }),
      })
      assert.equal(speed.status, 400, `provider=${JSON.stringify(provider)} must be refused for speed-test`)
      await speed.json()
    }
    assert.deepEqual(store.data.pricing, {})
    assert.deepEqual(store.data.speed, {})
  }, {
    speedTest: async () => ({ ms: 100, provider: 'p1' }),
  })
})

test('a speed sample that fails to persist leaves the previous valid sample in place', async () => {
  await withServer(async ({ store, call }) => {
    const previous = { ms: 123, at: '2026-12-09T00:00:00.000Z' }
    store.data.speed = { 'p2/model-a': previous }
    const originalUpdate = store.updateSpeed
    let nullCalls = 0
    store.updateSpeed = async (target, record) => {
      if (record === null) nullCalls += 1
      if (record !== null) throw new Error('disk full')
      return originalUpdate(target, record)
    }
    const response = await call('/api/speed-test', {
      method: 'POST',
      body: JSON.stringify({ provider: 'p2', model: 'model-a' }),
    })
    assert.equal(response.status, 500)
    assert.equal(nullCalls, 0, 'a persistence failure must not trigger the measurement-failure cleanup')
    assert.deepEqual(store.data.speed, { 'p2/model-a': previous })
  }, {
    speedTest: async () => ({ ms: 240, provider: 'p2' }),
  })
})

test('sanitizeSpeed resolves a legacy row to the station it measured', () => {
  const pool = [{ provider: 'p1', model: 'model-a' }, { provider: 'p2', model: 'model-a' }]
  // The row names p2, so only p2 gets it — not the sibling it never touched.
  assert.deepEqual(
    sanitizeSpeed({ 'model-a': { ms: 900, provider: 'p2' } }, pool),
    { 'p2/model-a': { ms: 900 } },
  )
  // The measured station is gone and the model has one station left: the row
  // can only have come from there.
  assert.deepEqual(
    sanitizeSpeed({ 'model-a': { ms: 900, provider: 'gone' } }, [{ provider: 'p9', model: 'model-a' }]),
    { 'p9/model-a': { ms: 900 } },
  )
  // Gone, and two candidates remain: refuse to attribute it to either.
  assert.deepEqual(
    sanitizeSpeed({ 'model-a': { ms: 900, provider: 'gone' } }, pool),
    {},
  )
  // No pool at all (state read before the pool exists) keeps the legacy fan-out.
  assert.deepEqual(
    sanitizeSpeed({ 'model-a': { ms: 900 } }, pool),
    { 'p1/model-a': { ms: 900 }, 'p2/model-a': { ms: 900 } },
  )
})

test('sanitizePricing drops a station key whose station left the pool', () => {
  const pool = [{ provider: 'p1', model: 'model-a' }]
  assert.deepEqual(sanitizePricing({ 'p1/model-a': 2, 'p2/model-a': 4 }, pool), { 'p1/model-a': 2 })
  // An empty pool cannot judge station keys, so they survive untouched.
  assert.deepEqual(sanitizePricing({ 'p2/model-a': 4 }, []), { 'p2/model-a': 4 })
})

test('PUT /api/pricing refuses a station that is not in the pool', async () => {
  await withServer(async ({ store, call }) => {
    const response = await call('/api/pricing', {
      method: 'PUT',
      body: JSON.stringify({ provider: 'ghost', model: 'model-a', stars: 3 }),
    })
    assert.equal(response.status, 400)
    assert.match((await response.json()).error, /station \(provider \+ model\) present in the pool/)
    assert.deepEqual(store.data.pricing, {})
  })
})

test('a 0.15.0 tab still saving by model id lands on every station of it', async () => {
  await withServer(async ({ store, call }) => {
    const response = await call('/api/pricing', {
      method: 'PUT',
      body: JSON.stringify({ model: 'model-a', stars: 4 }),
    })
    assert.equal(response.status, 200)
    assert.deepEqual((await response.json()).pricing, { 'p1/model-a': 4, 'p2/model-a': 4 })
    assert.deepEqual(store.data.pricing, { 'p1/model-a': 4, 'p2/model-a': 4 })
  })
})
