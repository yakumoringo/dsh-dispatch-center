import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildCatalog } from '../index.js'
import { writeStore } from '../store.js'

test('buildCatalog tolerates malformed rows in the stored pool', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-dispatch-catalog-'))
  const previous = process.env.DSH_DISPATCH_STORE
  process.env.DSH_DISPATCH_STORE = join(dir, 'store.json')
  try {
    await writeStore({
      pool: [
        null,
        'junk',
        { provider: '', model: 'm-1' },
        { provider: 'p1', model: 'm-1' },
        { provider: 'p2', model: 'm-1', enabled: false },
      ],
    })
    const ctx = {
      llm: {
        listProviders: () => [{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }],
        listModels: async () => [{ id: 'm-1' }],
        listConfigurableProviders: () => [],
      },
    }
    const catalog = await buildCatalog(ctx)
    const enabled = Object.fromEntries(
      catalog.providers.map(entry => [entry.provider, entry.models.map(model => [model.id, model.enabled])]),
    )
    assert.equal(enabled.p1[0][1], true)
    assert.equal(enabled.p2[0][1], false)
  } finally {
    if (previous === undefined) delete process.env.DSH_DISPATCH_STORE
    else process.env.DSH_DISPATCH_STORE = previous
    await rm(dir, { recursive: true, force: true })
  }
})
