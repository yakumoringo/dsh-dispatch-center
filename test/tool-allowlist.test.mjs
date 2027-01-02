import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply, resolveDispatchTools } from '../index.js'
import { readStore, sanitizeToolAllow, writeStore } from '../store.js'
import { startUiServer } from '../ui/server.js'

const schemas = ['grep', 'read', 'pwsh', 'edit', 'custom', 'run_code'].map(name => ({ name }))
const ctx = { tools: { schemas: () => schemas } }
const select = (spec, allow) => resolveDispatchTools(ctx, {}, spec, { allow })

test('sanitizeToolAllow rejects non-arrays', () => {
  for (const raw of [undefined, null, 'read', 1, { 0: 'read' }]) {
    assert.deepEqual(sanitizeToolAllow(raw), [])
  }
})

test('sanitizeToolAllow drops blank and non-string entries and trims names', () => {
  assert.deepEqual(sanitizeToolAllow(['', '  ', '\t\n', null, 1, ' read ', 'grep\t']), ['read', 'grep'])
})

test('sanitizeToolAllow deduplicates while preserving first-seen order', () => {
  assert.deepEqual(sanitizeToolAllow(['grep', 'read', ' grep ', 'read', 'glob']), ['grep', 'read', 'glob'])
})

test('sanitizeToolAllow caps the number of unique names at 200', () => {
  const names = Array.from({ length: 205 }, (_, i) => `tool_${i}`)
  assert.deepEqual(sanitizeToolAllow(['', names[0], ...names]), names.slice(0, 200))
})

test('an empty allowlist preserves explicit and full tool selection', () => {
  assert.deepEqual(select(['pwsh', 'run_code', 'read', 'unseen', 'pwsh'], []), {
    label: 'pwsh, run_code, read, unseen, pwsh',
    names: ['pwsh', 'read'],
    missing: ['unseen'],
    schemas: [schemas[2], schemas[1]],
    allow: [],
    narrowed: [],
  })
  assert.deepEqual(select('full', []).names, ['grep', 'read', 'pwsh', 'edit', 'custom'])
})

test('read and write presets retain only allowed tools, in preset order', () => {
  assert.deepEqual(select('read', ['grep', 'read', 'pwsh']).names, ['read', 'grep'])
  const write = select('write', ['pwsh', 'grep'])
  assert.deepEqual(write.names, ['grep', 'pwsh'])
  assert.deepEqual(write.schemas, [schemas[0], schemas[2]])
  assert.deepEqual(select('none', ['read']).names, [])
})

test('full is narrowed without admitting invisible or forbidden tools', () => {
  const allow = ['read', 'unseen', 'run_code']
  const full = select('full', allow)
  assert.deepEqual(full.names, ['read'])
  assert.deepEqual(full.schemas, [schemas[1]])
  assert.deepEqual(full.allow, allow)
  assert.deepEqual(full.missing, [])
  assert.deepEqual(full.narrowed, ['grep', 'pwsh', 'edit', 'custom'])
})

test('narrowed distinguishes removed visible tools from missing preset tools', () => {
  const read = select('read', ['grep'])
  assert.deepEqual(read.narrowed, ['read'])
  assert.ok(read.missing.includes('glob'))
  assert.ok(!read.narrowed.includes('glob'))
})

test('an explicit list rejects all its visible out-of-bounds names at once', () => {
  assert.throws(() => select(['read', 'pwsh', 'edit', 'pwsh'], ['read', 'grep', 'glob']), {
    message: 'tools ["pwsh","edit"] are outside the dispatch tool allowlist (allowed: read, grep, glob)',
  })
})

test('the error shows only the first 20 allowed names and an ellipsis', () => {
  const allow = Array.from({ length: 21 }, (_, i) => `allowed_${i}`)
  assert.throws(() => select(['pwsh'], allow), {
    message: `tools ["pwsh"] are outside the dispatch tool allowlist (allowed: ${allow.slice(0, 20).join(', ')}, …)`,
  })
})

test('invisible and forbidden explicit requests are not allowlist violations', () => {
  const result = select(['unseen', 'run_code', 'read'], ['read'])
  assert.deepEqual(result.names, ['read'])
  assert.deepEqual(result.missing, ['unseen'])
  assert.deepEqual(result.narrowed, [])
})

async function withStore(run) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-dispatch-allowlist-'))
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

test('config seeds an empty store and dispatch and permissions read the stored ceiling', async () => {
  await withStore(async () => {
    const tools = new Map()
    const requests = []
    const cleanups = []
    const host = {
      effect(setup) {
        const cleanup = setup()
        if (typeof cleanup === 'function') cleanups.push(cleanup)
      },
      tools: { ...ctx.tools, register: tool => { tools.set(tool.name, tool) } },
      llm: {
        listProviders: () => [{ id: 'test', name: 'Test' }],
        async *stream(request) {
          requests.push(request)
          yield { type: 'text-delta', text: 'ok' }
          yield { type: 'finish', reason: { kind: 'ok' } }
        },
      },
    }
    try {
      await writeStore({ pool: [{ provider: 'test', model: 'test-model' }] })
      await apply(host, { ui: false, toolAllow: [' read ', 'read'] })
      assert.deepEqual((await readStore()).toolAllow, ['read'])
      await apply(host, { ui: false, toolAllow: ['edit'] })
      assert.deepEqual((await readStore()).toolAllow, ['read'])
      const exec = { signal: new AbortController().signal }
      const dispatch = tools.get('dispatch_model')
      const permissions = tools.get('dispatch_permissions')
      const args = { provider: 'test', model: 'test-model', prompt: 'hi' }
      const result = await dispatch.execute({ ...args, tools: 'full' }, exec)
      assert.deepEqual(result.tools_allowlist, ['read'])
      assert.deepEqual(result.tools_used, ['read'])
      assert.deepEqual(requests[0].tools, [schemas[1]])
      await assert.rejects(dispatch.execute({ ...args, tools: ['edit'] }, exec), /tools \["edit"\] are outside/)
      assert.equal(requests.length, 1)
      await writeStore({ toolAllow: ['custom'] })
      await writeStore({ toolAllow: undefined, ui: { autoOpen: false } })
      const report = await permissions.execute({}, exec)
      assert.deepEqual(report.allowlist, ['custom'])
      assert.deepEqual(report.presets.map(({ name, count, tools }) => [name, count, tools]), [
        ['none', 0, []], ['read', 0, []], ['write', 0, []], ['full', 1, ['custom']],
      ])
      const plain = await dispatch.execute({ ...args, tools: 'read' }, exec)
      assert.deepEqual(plain.tools_allowlist, ['custom'])
      assert.equal(requests[1].tools, undefined)
    } finally {
      for (const cleanup of cleanups) cleanup()
    }
  })
})

test('settings API sanitizes, persists, reports and clears the allowlist', async () => {
  await withStore(async () => {
    const server = await startUiServer({
      store: { read: readStore, write: writeStore },
      state: { entries: [] },
      catalog: async () => ({ providers: [] }),
      preferredPort: 0,
    })
    try {
      const html = await (await fetch(server.url)).text()
      const token = /const TOKEN = '([0-9a-f]+)'/.exec(html)[1]
      const headers = { 'content-type': 'application/json', 'x-dispatch-token': token }
      const state = () => fetch(new URL('/api/state', server.url), { headers }).then(response => response.json())
      const save = toolAllow => fetch(new URL('/api/settings', server.url), {
        method: 'PUT', headers, body: JSON.stringify({ toolAllow }),
      })
      assert.deepEqual((await state()).toolAllow, [])
      const saved = await save([' read ', 'grep', '', 'read'])
      assert.equal(saved.status, 200)
      assert.deepEqual((await saved.json()).toolAllow, ['read', 'grep'])
      assert.deepEqual((await state()).toolAllow, ['read', 'grep'])
      const invalid = await save('edit')
      assert.equal(invalid.status, 400)
      await invalid.json()
      assert.deepEqual((await readStore()).toolAllow, ['read', 'grep'])
      const cleared = await save([])
      assert.equal(cleared.status, 200)
      assert.deepEqual((await cleared.json()).toolAllow, [])
      assert.deepEqual((await readStore()).toolAllow, [])
    } finally {
      await server.close()
    }
  })
})

test('config seeds an empty store with the legacy pool and dispatch works immediately', async () => {
  await withStore(async () => {
    const tools = new Map()
    const cleanups = []
    const requests = []
    const host = {
      effect(setup) { const cleanup = setup(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
      tools: { schemas: () => schemas, register: tool => { tools.set(tool.name, tool) } },
      llm: {
        listProviders: () => [{ id: 'legacy', name: 'Legacy' }],
        async *stream(request) {
          requests.push(request)
          yield { type: 'text-delta', text: 'ok' }
          yield { type: 'finish', reason: { kind: 'ok' } }
        },
      },
    }
    try {
      await apply(host, { ui: false, pool: [{ provider: 'legacy', model: 'm1', enabled: true }] })
      const status = await tools.get('dispatch_ui_status').execute({}, {})
      assert.deepEqual(status.pool, [{ provider: 'legacy', model: 'm1', enabled: true }])
      const result = await tools.get('dispatch_model').execute(
        { provider: 'legacy', model: 'm1', prompt: 'hi' },
        { signal: new AbortController().signal, agent: { id: 'agent-test' } },
      )
      assert.equal(result.reply, 'ok')
      assert.equal(requests.length, 1)
    } finally {
      for (const cleanup of cleanups) cleanup()
    }
  })
})

test('an inherited object name used as a tools preset fails as an unknown preset, not a TypeError', () => {
  for (const spec of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'bogus']) {
    assert.throws(() => select(spec, []), /unknown tools preset/)
  }
})
