import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { startUiServer } from '../ui/server.js'
import { readStore, updateRouteOwner, writeStore } from '../store.js'

/**
 * These cases run the real store against a throwaway DSH_DISPATCH_STORE, so the
 * override has to survive the same read/merge/write path the pool page uses.
 * No network, no account: only loopback HTTP to the server started per test.
 */
async function withServer(run) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-dispatch-route-owner-'))
  const previous = process.env.DSH_DISPATCH_STORE
  process.env.DSH_DISPATCH_STORE = join(dir, 'store.json')
  const store = {
    read: () => readStore(),
    write: patch => writeStore(patch),
    updateNote: async () => readStore(),
    updatePricing: async () => readStore(),
    updateSpeed: async () => readStore(),
    updateRouteOwner: (provider, owner) => updateRouteOwner(provider, owner),
  }
  const state = { entries: [{ provider: 'wb1', model: 'm-1', enabled: true }] }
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
    const call = (path, init = {}, useToken = true) => fetch(`${base}${path}`, {
      ...init,
      headers: {
        'content-type': 'application/json',
        ...(useToken ? { 'x-dispatch-token': token } : {}),
        ...(init.headers ?? {}),
      },
    })
    await run({ call, store })
  } finally {
    await server.close()
    if (previous === undefined) delete process.env.DSH_DISPATCH_STORE
    else process.env.DSH_DISPATCH_STORE = previous
    await rm(dir, { recursive: true, force: true })
  }
}

test('PUT /api/route-owner refuses a request without the page token', async () => {
  await withServer(async ({ call }) => {
    const response = await call('/api/route-owner', {
      method: 'PUT',
      body: JSON.stringify({ provider: 'wb1', owner: 'plugin' }),
    }, false)
    assert.equal(response.status, 403)
    assert.match((await response.json()).error, /token/)
  })
})

test('PUT /api/route-owner rejects a blank provider and an unknown owner', async () => {
  await withServer(async ({ call }) => {
    const blank = await call('/api/route-owner', { method: 'PUT', body: JSON.stringify({ provider: '  ', owner: 'plugin' }) })
    assert.equal(blank.status, 400)
    assert.match((await blank.json()).error, /provider must be a non-empty string/)

    const long = await call('/api/route-owner', {
      method: 'PUT',
      body: JSON.stringify({ provider: 'p'.repeat(201), owner: 'plugin' }),
    })
    assert.equal(long.status, 400)
    assert.match((await long.json()).error, /at most 200/)

    const bad = await call('/api/route-owner', { method: 'PUT', body: JSON.stringify({ provider: 'wb1', owner: 'auto' }) })
    assert.equal(bad.status, 400)
    assert.match((await bad.json()).error, /owner must be/)
  })
})

test('PUT /api/route-owner saves, exposes and clears an override without touching other keys', async () => {
  await withServer(async ({ call }) => {
    await writeStore({ pool: [{ provider: 'wb1', model: 'm-1', enabled: true }] })

    const saved = await call('/api/route-owner', { method: 'PUT', body: JSON.stringify({ provider: ' wb1 ', owner: 'plugin' }) })
    assert.equal(saved.status, 200)
    assert.deepEqual((await saved.json()).routePolicy, { wb1: 'plugin' })

    const state = await call('/api/state')
    assert.equal(state.status, 200)
    const body = await state.json()
    assert.deepEqual(body.routePolicy, { wb1: 'plugin' })
    assert.deepEqual(body.pool.map(entry => entry.provider), ['wb1'], 'the pool must not be rewritten')

    // The file itself carries it, and the other tables are untouched.
    const persisted = await readStore()
    assert.deepEqual(persisted.routePolicy, { wb1: 'plugin' })
    assert.equal(persisted.ui.port, 8791)
    assert.deepEqual(persisted.pool.map(entry => entry.provider), ['wb1'])

    const cleared = await call('/api/route-owner', { method: 'PUT', body: JSON.stringify({ provider: 'wb1', owner: null }) })
    assert.equal(cleared.status, 200)
    assert.deepEqual((await cleared.json()).routePolicy, {})
    assert.deepEqual((await readStore()).routePolicy, {})
  })
})

test('an old store without routePolicy reads as an empty table', async () => {
  await withServer(async ({ call }) => {
    // writeStore always writes the key, so plant a pre-0.17.0 file directly.
    const { writeFile } = await import('node:fs/promises')
    await writeFile(process.env.DSH_DISPATCH_STORE, JSON.stringify({ pool: [], ui: { autoOpen: true, port: 8791 } }), 'utf8')
    const state = await call('/api/state')
    assert.deepEqual((await state.json()).routePolicy, {})
  })
})
