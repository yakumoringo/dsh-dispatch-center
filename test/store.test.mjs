import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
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
