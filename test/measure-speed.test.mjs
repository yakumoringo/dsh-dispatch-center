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

function fakeThrottle({ acquireDelayMs = 0 } = {}) {
  const calls = { acquire: 0, report: 0 }
  const reports = []
  let released = 0
  return {
    calls,
    reports,
    get released() {
      return released
    },
    async acquire() {
      calls.acquire += 1
      if (acquireDelayMs > 0) await new Promise(resolve => setTimeout(resolve, acquireDelayMs))
      return () => { released += 1 }
    },
    report(_provider, outcome) {
      calls.report += 1
      reports.push(outcome)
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

test('the measured first-token latency excludes the pool queue wait', async () => {
  await withStore(async () => {
    const throttle = fakeThrottle({ acquireDelayMs: 70 })
    const state = createPoolState([{ provider: 'pi4', model: 'm-6' }])
    let streamAt = 0
    let firstTextAt = 0
    const ctx = {
      llm: {
        listConfigurableProviders: () => [{ provider: 'pi4', settingsNs: 'llm-pi-ai' }],
        stream() {
          streamAt = Date.now()
          return (async function* () {
            firstTextAt = Date.now()
            yield { type: 'text-delta', text: 'ok' }
            yield { type: 'finish', reason: { kind: 'ok' } }
          })()
        },
      },
    }
    const sample = await measureSpeed(ctx, state, throttle, { model: 'm-6', provider: 'pi4' })
    assert.equal(throttle.calls.acquire, 1)
    assert.equal(throttle.released, 1)
    assert.ok(sample.ms >= 1)
    assert.ok(sample.ms <= firstTextAt - streamAt + 25,
      `sample ${sample.ms} ms must stay close to the stream interval ${firstTextAt - streamAt} ms`)
    assert.ok(sample.ms < 70, `sample ${sample.ms} ms must not include the 70 ms queue wait`)
  })
})

test('a rate-limited probe reports the same cooldown signal as a dispatch', async () => {
  await withStore(async () => {
    const throttle = fakeThrottle()
    const state = createPoolState([{ provider: 'pi5', model: 'm-6' }])
    const ctx = {
      llm: {
        listConfigurableProviders: () => [{ provider: 'pi5', settingsNs: 'llm-pi-ai' }],
        stream() {
          return (async function* () {
            yield {
              type: 'finish',
              reason: { kind: 'error', failure: { code: 'RATE_LIMITED', message: '429 Too Many Requests; retry-after: 3' } },
            }
          })()
        },
      },
    }
    await assert.rejects(
      () => measureSpeed(ctx, state, throttle, { model: 'm-6', provider: 'pi5' }),
      /429/,
    )
    assert.equal(throttle.calls.report, 1)
    assert.deepEqual(throttle.reports, [{ rateLimited: true, retryAfterMs: 3000 }])
    assert.equal(throttle.released, 1)

    // A failure that only carries the code must still classify as a rate limit.
    const codeOnly = fakeThrottle()
    const codeOnlyCtx = {
      llm: {
        listConfigurableProviders: () => [{ provider: 'pi5', settingsNs: 'llm-pi-ai' }],
        stream() {
          return (async function* () {
            yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMITED' } } }
          })()
        },
      },
    }
    await assert.rejects(
      () => measureSpeed(codeOnlyCtx, state, codeOnly, { model: 'm-6', provider: 'pi5' }),
      /RATE_LIMITED/,
    )
    assert.equal(codeOnly.reports[0].rateLimited, true)
    assert.equal(codeOnly.reports[0].retryAfterMs, undefined)
    assert.equal(codeOnly.released, 1)
  })
})

test('a probe that ignores the abort signal still ends at the deadline and releases its permit', async () => {
  await withStore(async () => {
    const throttle = fakeThrottle()
    const state = createPoolState([{ provider: 'pi6', model: 'm-6' }])
    const ctx = {
      llm: {
        listConfigurableProviders: () => [{ provider: 'pi6', settingsNs: 'llm-pi-ai' }],
        stream() {
          return (async function* () {
            await new Promise(() => {})
          })()
        },
      },
    }
    const startedAt = Date.now()
    await assert.rejects(
      () => measureSpeed(ctx, state, throttle, { model: 'm-6', provider: 'pi6', timeoutMs: 30 }),
      /timed out after 30 ms/,
    )
    assert.ok(Date.now() - startedAt < 5000, 'the deadline must settle the probe without waiting for the stuck stream')
    assert.equal(throttle.calls.report, 1)
    assert.deepEqual(throttle.reports, [{ ok: false }])
    assert.equal(throttle.released, 1)
  })
})

test('a permit handed out by an abort callback never starts the request', async () => {
  await withStore(async () => {
    let releaseCalls = 0
    let streamCalls = 0
    const throttle = {
      view: () => ({ coolingUntil: 0 }),
      acquire(_provider, { signal }) {
        return new Promise((resolve) => {
          // Resolve synchronously from the abort listener, racing the deadline.
          signal.addEventListener('abort', () => resolve(() => { releaseCalls += 1 }), { once: true })
        })
      },
      report() {
        throw new Error('must not report a probe that never started')
      },
    }
    const state = createPoolState([{ provider: 'pi7', model: 'm-6' }])
    const ctx = {
      llm: {
        listConfigurableProviders: () => [{ provider: 'pi7', settingsNs: 'llm-pi-ai' }],
        stream() {
          streamCalls += 1
          return (async function* () {
            yield { type: 'text-delta', text: 'late' }
          })()
        },
      },
    }
    await assert.rejects(
      () => measureSpeed(ctx, state, throttle, { model: 'm-6', provider: 'pi7', timeoutMs: 20 }),
      /timed out after 20 ms/,
    )
    // Let a late permit (if the abort callback resolved one) reach its release.
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(streamCalls, 0)
    assert.equal(releaseCalls, 1)
  })
})

test('a throwing throttle report still releases the permit', async () => {
  await withStore(async () => {
    let releaseCalls = 0
    const throttle = {
      view: () => ({ coolingUntil: 0 }),
      async acquire() {
        return () => { releaseCalls += 1 }
      },
      report() {
        throw new Error('report failed')
      },
    }
    const state = createPoolState([{ provider: 'pi8', model: 'm-6' }])
    const ctx = {
      llm: {
        listConfigurableProviders: () => [{ provider: 'pi8', settingsNs: 'llm-pi-ai' }],
        stream() {
          return (async function* () {
            yield { type: 'text-delta', text: 'ok' }
            yield { type: 'finish', reason: { kind: 'ok' } }
          })()
        },
      },
    }
    await assert.rejects(
      () => measureSpeed(ctx, state, throttle, { model: 'm-6', provider: 'pi8' }),
      /report failed/,
    )
    assert.equal(releaseCalls, 1)
  })
})

test('a structured rate-limit rejection is classified like a dispatch failure', async () => {
  await withStore(async () => {
    const throttle = fakeThrottle()
    const state = createPoolState([{ provider: 'pi9', model: 'm-6' }])
    const ctx = {
      llm: {
        listConfigurableProviders: () => [{ provider: 'pi9', settingsNs: 'llm-pi-ai' }],
        stream() {
          return (async function* () {
            throw Object.assign(new Error('request rejected'), { status: 429, retryAfterMs: 12000 })
          })()
        },
      },
    }
    await assert.rejects(
      () => measureSpeed(ctx, state, throttle, { model: 'm-6', provider: 'pi9' }),
      /request rejected/,
    )
    assert.deepEqual(throttle.reports, [{ rateLimited: true, retryAfterMs: 12000 }])
    assert.equal(throttle.released, 1)
  })
})
