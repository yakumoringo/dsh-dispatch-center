import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { measureSpeed } from '../index.js'
import { createPoolState } from '../pool.js'

/** Throwaway store so the speed probe reads the same defaults a real host would. */
async function withStore(run) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-dispatch-speed-'))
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

function fakeThrottle() {
  const calls = { acquire: 0, report: 0 }
  return {
    calls,
    async acquire() {
      calls.acquire += 1
      return () => {}
    },
    report() {
      calls.report += 1
    },
    view: () => ({ coolingUntil: 0 }),
  }
}

function fakeCtx(configurable) {
  return {
    llm: {
      listConfigurableProviders: () => configurable,
      stream() {
        return (async function* () {
          yield { type: 'text-delta', text: 'ok' }
          yield { type: 'finish', reason: { kind: 'ok' } }
        })()
      },
    },
  }
}

test('a speed probe on a plugin-owned route never touches the pool throttle', async () => {
  await withStore(async () => {
    const throttle = fakeThrottle()
    const state = createPoolState([{ provider: 'wb6', model: 'm-6' }])
    const ctx = fakeCtx([{ provider: 'wb6', settingsNs: 'dsh-connect-workbuddy' }])
    const sample = await measureSpeed(ctx, state, throttle, { model: 'm-6', provider: 'wb6' })
    assert.equal(sample.provider, 'wb6')
    assert.ok(sample.ms >= 1)
    assert.equal(throttle.calls.acquire, 0)
    assert.equal(throttle.calls.report, 0)
  })
})

test('a speed probe on a pool-owned route still waits for and reports the permit', async () => {
  await withStore(async () => {
    const throttle = fakeThrottle()
    const state = createPoolState([{ provider: 'pi3', model: 'm-6' }])
    const ctx = fakeCtx([{ provider: 'pi3', settingsNs: 'llm-pi-ai' }])
    const sample = await measureSpeed(ctx, state, throttle, { model: 'm-6', provider: 'pi3' })
    assert.equal(sample.provider, 'pi3')
    assert.equal(throttle.calls.acquire, 1)
    assert.equal(throttle.calls.report, 1)
  })
})
