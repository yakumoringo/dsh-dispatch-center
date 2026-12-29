import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  classifyRouteOwner,
  isConfigCarrierNamespace,
  isLoopbackBaseURL,
  isPluginNamespace,
  ROUTE_OWNER_PLUGIN,
  ROUTE_OWNER_POOL,
} from '../lib/route-owner.js'

test('a loopback defaultBaseURL marks the route as plugin-owned', () => {
  // The provider is a local shim: the plugin that starts that shim owns the transport.
  const owner = classifyRouteOwner({
    provider: 'local-shim',
    descriptor: { provider: 'local-shim', settingsNs: 'some-other-settings', defaultBaseURL: 'http://127.0.0.1:9911/v1' },
  })
  assert.equal(owner.owner, ROUTE_OWNER_PLUGIN)
  assert.equal(owner.decided, true)
  assert.equal(owner.reason, 'loopback-endpoint')
})

test('every loopback spelling is recognised and a public host is not', () => {
  for (const url of ['http://127.0.0.1:8791', 'http://localhost:11434/v1', 'http://[::1]:8080', 'http://0.0.0.0:1234']) {
    assert.equal(isLoopbackBaseURL(url), true, url)
  }
  for (const url of ['https://api.example.com/v1', '', undefined, 'not a url', 'http://127.0.0.1.example.com']) {
    assert.equal(isLoopbackBaseURL(url), false, String(url))
  }
})

test('a config-carrier settings namespace stays pool-owned', () => {
  const owner = classifyRouteOwner({
    provider: 'gptch',
    descriptor: { provider: 'gptch', settingsNs: 'dsh-llm-pi-ai', defaultBaseURL: 'https://api.example.com/v1' },
  })
  assert.equal(owner.owner, ROUTE_OWNER_POOL)
  assert.equal(owner.reason, 'config-carrier')
  assert.equal(isConfigCarrierNamespace('llm-pi-ai'), true)
  assert.equal(isConfigCarrierNamespace('pi-ai'), true)
  assert.equal(isConfigCarrierNamespace('dsh-llm-pi-ai'), true)
  assert.equal(isConfigCarrierNamespace('dsh-connect-workbuddy'), false)
})

test('built-in account transports are pool-owned whatever else they declare', () => {
  for (const provider of ['deepseek-official', 'deepseek-account']) {
    const owner = classifyRouteOwner({ provider, descriptor: { provider, settingsNs: 'dsh-connect-x' } })
    assert.equal(owner.owner, ROUTE_OWNER_POOL)
    assert.equal(owner.reason, 'builtin-account')
  }
})

test('a plugin namespace marks the route as plugin-owned', () => {
  const owner = classifyRouteOwner({
    provider: 'workbuddy',
    descriptor: { provider: 'workbuddy', settingsNs: 'dsh-connect-workbuddy' },
  })
  assert.equal(owner.owner, ROUTE_OWNER_PLUGIN)
  assert.equal(owner.reason, 'plugin-namespace')
  assert.equal(owner.ownerNs, 'dsh-connect-workbuddy')
  assert.equal(isPluginNamespace('trae-global'), true)
  assert.equal(isPluginNamespace('qoder'), true)
})

test('an undecidable route stays on the pool scheduler', () => {
  // No descriptor (host listed the route without details) — the pool keeps it.
  const missing = classifyRouteOwner({ provider: 'mystery', descriptor: undefined })
  assert.equal(missing.owner, ROUTE_OWNER_POOL)
  assert.equal(missing.reason, 'unknown')
  assert.equal(missing.decided, true)

  // Empty settings and no base URL are still undecidable, never guessed.
  const blank = classifyRouteOwner({ provider: 'mystery', descriptor: { provider: 'mystery', settingsNs: '', defaultBaseURL: '' } })
  assert.equal(blank.owner, ROUTE_OWNER_POOL)
})

test('a host without the descriptor service degrades to pool and decides nothing', () => {
  const owner = classifyRouteOwner({
    provider: 'workbuddy',
    descriptor: { provider: 'workbuddy', settingsNs: 'dsh-connect-workbuddy', defaultBaseURL: 'http://127.0.0.1:9911' },
    hostSupported: false,
  })
  assert.equal(owner.owner, ROUTE_OWNER_POOL)
  assert.equal(owner.decided, false)
  assert.equal(owner.ownerNs, undefined)
})

test('routePolicy overrides the automatic decision in both directions', () => {
  const forcedPlugin = classifyRouteOwner({
    provider: 'gptch',
    descriptor: { provider: 'gptch', settingsNs: 'llm-pi-ai' },
    routePolicy: { gptch: 'plugin' },
  })
  assert.equal(forcedPlugin.owner, ROUTE_OWNER_PLUGIN)
  assert.equal(forcedPlugin.reason, 'override')

  const forcedPool = classifyRouteOwner({
    provider: 'workbuddy',
    descriptor: { provider: 'workbuddy', settingsNs: 'dsh-connect-workbuddy', defaultBaseURL: 'http://127.0.0.1:9911' },
    routePolicy: { workbuddy: 'pool' },
  })
  assert.equal(forcedPool.owner, ROUTE_OWNER_POOL)
  assert.equal(forcedPool.reason, 'override')
})

test('a malformed or unrelated routePolicy never changes the decision', () => {
  const descriptor = { provider: 'workbuddy', settingsNs: 'dsh-connect-workbuddy' }
  for (const routePolicy of [null, 'plugin', [], { workbuddy: 'bogus' }, { other: 'plugin' }]) {
    const owner = classifyRouteOwner({ provider: 'workbuddy', descriptor, routePolicy })
    assert.equal(owner.owner, ROUTE_OWNER_PLUGIN, JSON.stringify(routePolicy))
    assert.equal(owner.reason, 'plugin-namespace')
  }
})
