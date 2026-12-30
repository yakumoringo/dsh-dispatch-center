import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startUiServer } from '../ui/server.js'

function memoryStore() {
  const data = {
    pool: [], ui: { autoOpen: true, port: 8791 }, notes: {}, throttle: { concurrency: 2, rpm: 30 }, toolAllow: [],
    cli: {
      enabled: false,
      command: 'C:\\tools\\dsh.cmd',
      profile: 'headless',
      providers: { ali: { patches: ['custom.yml'], approvalPolicy: 'never', sessionId: 'secret-session' } },
    },
  }
  return {
    data,
    async read() { return structuredClone(data) },
    async write(patch) {
      if (patch.cli !== undefined) {
        data.cli = { ...data.cli, ...patch.cli, providers: patch.cli.providers === undefined ? data.cli.providers : { ...data.cli.providers, ...patch.cli.providers } }
      }
      const rest = { ...patch }; delete rest.cli; Object.assign(data, structuredClone(rest))
      return structuredClone(data)
    },
  }
}

async function withServer(run) {
  const store = memoryStore()
  const server = await startUiServer({ store, state: { entries: [] }, catalog: async () => ({ providers: [] }), preferredPort: 0 })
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
    await run({ store, call, html })
  } finally {
    await server.close()
  }
}

test('settings page exposes the CLI dispatch switch and only toggles it through the settings API', async () => {
  await withServer(async ({ store, call, html }) => {
    assert.match(html, /id="cli-enabled"/)
    assert.match(html, /id="cli-providers-meta"/)
    assert.match(html, /cli-enabled.*addEventListener/s)

    const state = await call('/api/state')
    assert.equal(state.status, 200)
    const stateJson = await state.json()
    assert.deepEqual(stateJson.cli, { enabled: false, providers: ['ali'] })
    assert.equal(stateJson.cli.command, undefined)
    assert.equal(JSON.stringify(stateJson).includes('secret-session'), false)

    const saved = await call('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({
        autoOpen: true, port: 8791, throttle: { concurrency: 2, rpm: 30 }, toolAllow: [],
        cli: { enabled: true },
      }),
    })
    assert.equal(saved.status, 200)
    const savedJson = await saved.json()
    assert.deepEqual(savedJson.cli, { enabled: true, providers: ['ali'] })
    assert.equal(store.data.cli.enabled, true)
    assert.equal(store.data.cli.command, 'C:\\tools\\dsh.cmd')
    assert.deepEqual(store.data.cli.providers.ali.patches, ['custom.yml'])

    const extra = await call('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ autoOpen: true, port: 8791, throttle: { concurrency: 2, rpm: 30 }, toolAllow: [], cli: { enabled: true, command: 'evil' } }),
    })
    assert.equal(extra.status, 400)
    assert.match((await extra.json()).error, /only accepts/ )

    const disabled = await call('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ autoOpen: true, port: 8791, throttle: { concurrency: 2, rpm: 30 }, toolAllow: [], cli: { enabled: false } }),
    })
    assert.equal(disabled.status, 200)
    assert.equal((await disabled.json()).cli.enabled, false)
    assert.equal(store.data.cli.providers.ali.approvalPolicy, 'never')
  })
})
