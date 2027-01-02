import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

/** Point the store at a scratch file for this process; tests run isolated. */
async function scratchStore() {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-dispatch-store-'))
  process.env.DSH_DISPATCH_STORE = path.join(dir, 'store.json')
  return { dir, file: process.env.DSH_DISPATCH_STORE }
}

test('concurrent writes merge instead of overwriting each other', async () => {
  const { file } = await scratchStore()
  const { writeStore, readStore } = await import('../store.js')
  await Promise.all([
    writeStore({ pool: [{ provider: 'a', model: 'm' }] }),
    writeStore({ ui: { autoOpen: false, port: 9999 } }),
    writeStore({ notes: { m: 'first' } }),
  ])
  const state = await readStore()
  assert.deepEqual(state.pool, [{ provider: 'a', model: 'm' }])
  assert.equal(state.ui.port, 9999)
  assert.equal(state.notes.m, 'first')
  const text = await readFile(file, 'utf8')
  assert.doesNotThrow(() => JSON.parse(text))
})

test('a corrupt store is moved aside instead of silently replaced', async () => {
  const { dir, file } = await scratchStore()
  await writeFile(file, '{ not json', 'utf8')
  const { readStore } = await import('../store.js')
  const state = await readStore()
  assert.deepEqual(state.pool, [])
  const names = await readdir(dir)
  assert.ok(names.some(name => name.includes('.corrupt-')), `backup missing: ${names.join(', ')}`)
  assert.ok(!names.some(name => name.endsWith('.tmp')), 'temp file left behind')
})

test('updateNote merges by key and deletes on empty text', async () => {
  const { file } = await scratchStore()
  const { updateNote, readStore } = await import('../store.js')
  await updateNote('one', 'first note')
  await updateNote('two', 'second note')
  let state = await readStore()
  assert.deepEqual(state.notes, { one: 'first note', two: 'second note' })
  await updateNote('one', null)
  state = await readStore()
  assert.deepEqual(state.notes, { two: 'second note' })
  const text = await readFile(file, 'utf8')
  assert.ok(text.includes('second note'))
})

test('routePolicy defaults to empty, drops invalid rows, and keeps an old file readable', async () => {
  const { file } = await scratchStore()
  // A pre-0.17.0 file has no routePolicy key at all: it must read as "{}", never throw.
  await writeFile(file, JSON.stringify({ pool: [{ provider: 'a', model: 'm' }], notes: { m: 'old' } }), 'utf8')
  const { readStore, writeStore } = await import('../store.js')
  let state = await readStore()
  assert.deepEqual(state.routePolicy, {})
  assert.equal(state.notes.m, 'old')

  await writeStore({ routePolicy: { a: 'plugin', b: 'pool', c: 'bogus', '': 'plugin' } })
  state = await readStore()
  assert.deepEqual(state.routePolicy, { a: 'plugin', b: 'pool' }, 'invalid owners and empty ids are dropped')

  // A writer that does not mention routePolicy leaves the overrides alone.
  await writeStore({ notes: { m: 'new' } })
  state = await readStore()
  assert.deepEqual(state.routePolicy, { a: 'plugin', b: 'pool' })
})

test('legacy rows whose model id contains a slash still fan out over that model', async () => {
  const { sanitizePricing, sanitizeSpeed } = await import('../store.js')
  const pool = [
    { provider: 'p1', model: 'meta/llama-3' },
    { provider: 'p2', model: 'meta/llama-3' },
  ]
  assert.deepEqual(sanitizePricing({ 'meta/llama-3': 4 }, pool), {
    'p1/meta/llama-3': 4,
    'p2/meta/llama-3': 4,
  })
  assert.deepEqual(sanitizeSpeed({ 'meta/llama-3': { ms: 900 } }, pool), {
    'p1/meta/llama-3': { ms: 900 },
    'p2/meta/llama-3': { ms: 900 },
  })
  // A real station key wins over a legacy model-wide row for the same target.
  assert.deepEqual(sanitizePricing({ 'p1/meta/llama-3': 2, 'meta/llama-3': 4 }, pool), {
    'p1/meta/llama-3': 2,
    'p2/meta/llama-3': 4,
  })
})

test('the 500-row cap also holds when legacy rows fan out', async () => {
  const { sanitizePricing } = await import('../store.js')
  const pool = Array.from({ length: 520 }, (_, index) => ({ provider: `p${index}`, model: 'm' }))
  assert.equal(Object.keys(sanitizePricing({ m: 3 }, pool)).length, 500)
})

test('an explicit station row still overwrites a legacy fan-out at the 500-row cap', async () => {
  const { sanitizePricing } = await import('../store.js')
  const pool = Array.from({ length: 500 }, (_, index) => ({ provider: `p${index}`, model: 'm' }))
  const out = sanitizePricing({ m: 3, 'p1/m': 5 }, pool)
  assert.equal(Object.keys(out).length, 500)
  assert.equal(out['p1/m'], 5)
  assert.equal(out['p2/m'], 3)
})

test('readStore(seed) returns the seeded state and never overwrites an existing file', async () => {
  await scratchStore()
  const { readStore, writeStore } = await import('../store.js')
  const seed = { pool: [{ provider: 'legacy', model: 'm1', enabled: true }] }

  const first = await readStore(seed)
  assert.deepEqual(first.pool, seed.pool, 'the first read must return what the seed wrote')
  assert.deepEqual((await readStore()).pool, seed.pool)

  await writeStore({ pool: [] })
  const existing = await readStore(seed)
  assert.deepEqual(existing.pool, [], 'a seed must not overwrite an existing store, even an empty pool')
  assert.deepEqual((await readStore()).pool, [])
})

test('a corrupt store whose quarantine rename fails rejects and keeps the original file', async () => {
  const { dir, file } = await scratchStore()
  await writeFile(file, '{ not json', 'utf8')
  const fixedNow = 1_700_000_000_000
  const blocker = `${file}.corrupt-${fixedNow}.json`
  const originalNow = Date.now
  Date.now = () => fixedNow
  await mkdir(blocker)
  try {
    const { readStore, writeStore } = await import('../store.js')
    await assert.rejects(readStore(), (error) => /could not be moved aside/.test(error?.message) && error?.cause !== undefined)
    await assert.rejects(writeStore({ notes: { m: 'x' } }), /could not be moved aside/)
    assert.equal(await readFile(file, 'utf8'), '{ not json', 'a failed quarantine must not touch the original bytes')

    // Once the blocker is gone the same file recovers: quarantine succeeds and
    // the next read returns defaults.
    await rm(blocker, { recursive: true, force: true })
    const recovered = await readStore()
    assert.deepEqual(recovered.pool, [])
    const after = await readdir(dir)
    assert.ok(after.some((name) => name === `store.json.corrupt-${fixedNow}.json`), `backup missing; dir has: ${after.join(', ')}`)
  } finally {
    Date.now = originalNow
  }
})

test('a UTF-8 BOM on an otherwise valid store is ignored, not quarantined', async () => {
  const { dir, file } = await scratchStore()
  await writeFile(file, '\uFEFF' + JSON.stringify({ pool: [{ provider: 'p', model: 'm' }], notes: { m: 'ok' } }), 'utf8')
  const { readStore } = await import('../store.js')
  const state = await readStore()
  assert.deepEqual(state.pool, [{ provider: 'p', model: 'm' }])
  assert.equal(state.notes.m, 'ok')
  assert.ok(!(await readdir(dir)).some((name) => name.includes('.corrupt-')), 'a BOM must not quarantine the store')
})

test('a read error that is not bad JSON is rethrown without moving the store', async () => {
  const { dir, file } = await scratchStore()
  // The store path is a directory: readFile fails with EISDIR. That says
  // nothing about the stored JSON, so it must not be quarantined as corrupt
  // (which would move it aside and let the next save write defaults).
  await mkdir(file)
  await writeFile(path.join(file, 'keep.txt'), 'precious', 'utf8')
  const { readStore, writeStore } = await import('../store.js')
  await assert.rejects(readStore(), (error) => error?.code === 'EISDIR')
  await assert.rejects(writeStore({ notes: { m: 'x' } }), (error) => error?.code === 'EISDIR')
  assert.deepEqual(await readdir(dir), ['store.json'])
  assert.equal(await readFile(path.join(file, 'keep.txt'), 'utf8'), 'precious')
})
