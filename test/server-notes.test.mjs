import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startUiServer } from '../ui/server.js'

/** In-memory stand-in for store.js; the route only needs read/write/updateNote. */
function memoryStore() {
  const data = { pool: [], ui: { autoOpen: true, port: 8791 }, notes: {} }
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
  }
}

async function withServer(run) {
  const store = memoryStore()
  const state = { entries: [] }
  const server = await startUiServer({
    store,
    state,
    catalog: async () => ({ providers: [] }),
    preferredPort: 0,
  })
  const base = `http://127.0.0.1:${server.port}`
  try {
    const page = await fetch(`${base}/`)
    const html = await page.text()
    const match = /const TOKEN = '([0-9a-f]+)'/.exec(html)
    assert.ok(match, 'page must carry the request token')
    const token = match[1]
    const call = (path, init = {}) => fetch(`${base}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', 'x-dispatch-token': token, ...(init.headers ?? {}) },
    })
    await run({ store, call })
  } finally {
    await server.close()
  }
}

test('PUT /api/notes saves, trims, and deletes a description', async () => {
  await withServer(async ({ store, call }) => {
    const saved = await call('/api/notes', { method: 'PUT', body: JSON.stringify({ model: 'model-a', text: '  good at code  ' }) })
    assert.equal(saved.status, 200)
    assert.deepEqual((await saved.json()).notes, { 'model-a': 'good at code' })
    assert.deepEqual(store.data.notes, { 'model-a': 'good at code' })

    const removed = await call('/api/notes', { method: 'PUT', body: JSON.stringify({ model: 'model-a', text: '   ' }) })
    assert.equal(removed.status, 200)
    assert.deepEqual((await removed.json()).notes, {})

    const state = await call('/api/state')
    assert.equal(state.status, 200)
    assert.deepEqual((await state.json()).notes, {})
  })
})

test('PUT /api/notes rejects a blank model and an over-long text', async () => {
  await withServer(async ({ call }) => {
    const noModel = await call('/api/notes', { method: 'PUT', body: JSON.stringify({ model: '  ', text: 'x' }) })
    assert.equal(noModel.status, 400)
    assert.match((await noModel.json()).error, /model must be a non-empty string/)

    const tooLong = await call('/api/notes', { method: 'PUT', body: JSON.stringify({ model: 'model-a', text: 'x'.repeat(2001) }) })
    assert.equal(tooLong.status, 400)
    assert.match((await tooLong.json()).error, /at most 2000/)

    const notString = await call('/api/notes', { method: 'PUT', body: JSON.stringify({ model: 'model-a', text: 5 }) })
    assert.equal(notString.status, 400)
    assert.match((await notString.json()).error, /text must be a string/)
  })
})

test('PUT /api/notes requires the page token', async () => {
  await withServer(async ({ call }) => {
    const noToken = await call('/api/notes', { method: 'PUT', headers: { 'x-dispatch-token': 'stale' }, body: JSON.stringify({ model: 'a', text: 'b' }) })
    assert.equal(noToken.status, 403)
    assert.match((await noToken.json()).error, /token/)
  })
})

test('PUT /api/pool refuses a missing or non-array entries field', async () => {
  await withServer(async ({ store, call }) => {
    const missing = await call('/api/pool', { method: 'PUT', body: JSON.stringify({}) })
    assert.equal(missing.status, 400)
    assert.match((await missing.json()).error, /entries must be an array/)
    assert.deepEqual(store.data.pool, [])

    const wrongType = await call('/api/pool', { method: 'PUT', body: JSON.stringify({ entries: 'x' }) })
    assert.equal(wrongType.status, 400)

    const saved = await call('/api/pool', { method: 'PUT', body: JSON.stringify({ entries: [{ provider: 'p', model: 'm' }] }) })
    assert.equal(saved.status, 200)
    assert.deepEqual(store.data.pool, [{ provider: 'p', model: 'm', enabled: true }])
  })
})

test('bad JSON bodies answer 400 and cross-origin requests answer 403', async () => {
  await withServer(async ({ call }) => {
    const bad = await call('/api/pool', { method: 'PUT', body: '{ nope' })
    assert.equal(bad.status, 400)
    assert.match((await bad.json()).error, /valid JSON/)

    const cross = await call('/api/state', { headers: { origin: 'http://127.0.0.1.evil.test:1' } })
    assert.equal(cross.status, 403)
    assert.match((await cross.json()).error, /cross-origin/)
  })
})
