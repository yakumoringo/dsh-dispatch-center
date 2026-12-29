import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assertEnabledTarget, enabledPool, resolveProvider } from '../index.js'

const state = {
  entries: [
    { provider: 'p1', model: 'm-a', enabled: false },
    { provider: 'p2', model: 'm-a', enabled: true },
    { provider: 'p3', model: 'm-a' },
    { provider: 'p4', model: 'm-b', enabled: false },
  ],
}

function fakeCtx(advertise = { p1: ['m-a'], p2: ['m-a'], p3: ['m-a'], p9: ['m-a'] }) {
  return {
    llm: {
      listProviders: () => Object.keys(advertise).map(id => ({ id, name: id })),
      listModels: async id => (advertise[id] ?? []).map(model => ({ id: model })),
    },
  }
}

test('enabledPool keeps entries whose enabled flag is not false', () => {
  assert.deepEqual(enabledPool(state).map(entry => entry.provider), ['p2', 'p3'])
})

test('assertEnabledTarget refuses a disabled or missing pair', () => {
  assert.throws(() => assertEnabledTarget(state, 'p1', 'm-a'), /not enabled in the 号池 settings/)
  assert.throws(() => assertEnabledTarget(state, 'p9', 'm-a'), /not enabled in the 号池 settings/)
  assert.throws(() => assertEnabledTarget(state, 'p2', 'm-b'), /not enabled/)
  assert.doesNotThrow(() => assertEnabledTarget(state, 'p2', 'm-a'))
  assert.doesNotThrow(() => assertEnabledTarget(state, 'p3', 'm-a'))
})

test('resolveProvider never falls back to a route outside the enabled pool', async () => {
  // p9 advertises m-a but is not in the pool at all; p1 is in the pool but disabled.
  const provider = await resolveProvider(fakeCtx(), state, 'm-a')
  assert.equal(provider, 'p2')
})

test('resolveProvider throws when every candidate for a model is disabled', async () => {
  const onlyDisabled = { entries: [{ provider: 'p1', model: 'm-a', enabled: false }] }
  await assert.rejects(resolveProvider(fakeCtx(), onlyDisabled, 'm-a'), /not enabled in the 号池 settings/)
})

test('resolveProvider prefers an enabled station that is not cooling', async () => {
  const throttle = {
    view: id => ({ coolingUntil: id === 'p2' ? Date.now() + 60_000 : 0 }),
  }
  const provider = await resolveProvider(fakeCtx(), state, 'm-a', throttle)
  assert.equal(provider, 'p3')
})
