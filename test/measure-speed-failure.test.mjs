import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { measureSpeed } from '../index.js'
import { createPoolState } from '../pool.js'

/**
 * Regression for the speed probe's success verdict: an empty stream, an error
 * finish, or a lone tool-call must never be banked as a "fresh" latency sample.
 * The fake ctx below never touches the network.
 */
async function withStore(run) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-dispatch-speedfail-'))
  const previous = process.env.DSH_DISPATCH_STORE
  process.env.DSH_DISPATCH_STORE = join(dir, 'store.json')
  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env.DSH_DISPATCH_STORE
    else process.env.DSH_DISPATCH_STORE = previous
    await rm(dir, { recursive: true, force: true })
  }
}

function fakeThrottle() {
  return {
    async acquire() {
      return () => {}
    },
    report() {},
    view: () => ({ coolingUntil: 0 }),
  }
}

/** A ctx whose stream yields the supplied chunks, in order. */
function ctxYielding(chunks) {
  return {
    llm: {
      listConfigurableProviders: () => [{ provider: 'wb7', settingsNs: 'dsh-connect-workbuddy' }],
      stream() {
        return (async function* () {
          for (const chunk of chunks) yield chunk
        })()
      },
    },
  }
}

async function run(chunks) {
  const state = createPoolState([{ provider: 'wb7', model: 'm-7' }])
  return withStore(() => measureSpeed(ctxYielding(chunks), state, fakeThrottle(), { model: 'm-7', provider: 'wb7' }))
}

test('a probe that receives real text still banks its first-text latency', async () => {
  const sample = await run([
    { type: 'text-delta', text: 'ok' },
    { type: 'finish', reason: { kind: 'ok' } },
  ])
  assert.equal(sample.provider, 'wb7')
  assert.ok(sample.ms >= 1, 'first-text latency must be a positive number')
})

test('a probe that ends without any text fails instead of banking a sample', async () => {
  await assert.rejects(
    () => run([{ type: 'finish', reason: { kind: 'ok' } }]),
    /without non-empty text/,
  )
})

test('a probe whose stream finishes with an error fails and keeps the reason', async () => {
  await assert.rejects(
    () => run([{
      type: 'finish',
      reason: { kind: 'error', failure: { message: 'workbuddy upstream gateway auth rejection (http 401)' } },
    }]),
    /401/,
  )
})

test('a probe that only sees a tool-call delta is not a successful reply', async () => {
  await assert.rejects(
    () => run([
      { type: 'tool-call-delta', index: 0, id: 'call-1', name: 'read', argumentsDelta: '{}' },
      { type: 'finish', reason: { kind: 'ok' } },
    ]),
    /without non-empty text|tool-call/,
  )
})

test('a reasoning model that never emits text still banks the first reasoning delta', async () => {
  const sample = await run([
    { type: 'reasoning-delta', text: 'thinking' },
    { type: 'finish', reason: { kind: 'ok' } },
  ])
  assert.equal(sample.provider, 'wb7')
  assert.ok(sample.ms >= 1, 'a live reasoning stream must not be banked as a failure')
})
