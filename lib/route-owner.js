/**
 * Whose scheduler owns a provider route.
 *
 * dsh-dispatch wraps every dispatch in its own pool-level scheduler: a
 * concurrency/RPM gate, a 429 cooldown, and pool-order selection. That layer is
 * the right owner only for routes the pool itself carries — the host's built-in
 * account transports and pure-configuration providers moved by the host.
 *
 * A route registered by another plugin ships its own transport, retry policy,
 * account rotation and model catalog. Wrapping it in the pool gate would double
 * schedule it: the plugin's own limiter and the pool's would fight, an empty
 * advertised catalog would wrongly reject a model the plugin can serve, and the
 * plugin's session-affinity routing would never see a session id. Such a route
 * schedules itself; the pool still chooses the model.
 *
 * Everything in this file is a pure function over facts the host already
 * declares, so a decision is unit-testable without a running host.
 */

/** Owner values carried in tool output and in the store's `routePolicy`. */
export const ROUTE_OWNER_POOL = 'pool'
export const ROUTE_OWNER_PLUGIN = 'plugin'

/** Provider ids the host itself transports with an account login. */
const BUILTIN_ACCOUNT_PROVIDERS = ['deepseek-official', 'deepseek-account']

/**
 * settings namespaces that only carry configuration: the provider plugin
 * supplies endpoint/key/model rows and the host moves the bytes itself.
 * `settingsNs` may be the bare namespace or namespaced by the registering
 * plugin id, so the tail is what is compared.
 */
const CONFIG_CARRIER_NAMESPACES = ['llm-pi-ai', 'pi-ai']

/**
 * settings namespace markers of plugins that ship their own transport. The
 * `dsh-connect-` prefix is the convention a connect plugin registers under;
 * the product names catch an adapter that registers under a bare id.
 */
const PLUGIN_NAMESPACE_MARKERS = ['dsh-connect-', 'workbuddy', 'trae', 'qoder']

/** Trimmed string, or '' for anything else. */
function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * A base URL that points back at this machine: the provider is a local shim,
 * and the plugin that starts that shim owns the transport.
 */
export function isLoopbackBaseURL(raw) {
  const value = text(raw)
  if (value === '') return false
  let hostname
  try {
    hostname = new URL(value).hostname
  } catch {
    return false
  }
  const host = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '0.0.0.0'
}

/** Whether a settings namespace belongs to a pure-configuration carrier. */
export function isConfigCarrierNamespace(raw) {
  const ns = text(raw).toLowerCase()
  if (ns === '') return false
  return CONFIG_CARRIER_NAMESPACES.some(marker =>
    ns === marker || ns.endsWith(`/${marker}`) || ns.endsWith(`.${marker}`) || ns.endsWith(`-${marker}`),
  )
}

/** Whether a settings namespace marks a plugin that owns its transport. */
export function isPluginNamespace(raw) {
  const ns = text(raw).toLowerCase()
  if (ns === '') return false
  return PLUGIN_NAMESPACE_MARKERS.some(marker => ns.includes(marker))
}

/** Human label for one owner value; unknown values read as 号池托管. */
export function routeOwnerLabel(owner) {
  return owner === ROUTE_OWNER_PLUGIN ? '插件自有' : '号池托管'
}

/**
 * Decide who schedules one provider route.
 *
 * Rules, first match wins (the spec order, so a config carrier that also points
 * at loopback is still a config carrier):
 *   1. an explicit `routePolicy[provider]` override;
 *   2. deepseek-official / deepseek-account — built-in account transport, pool;
 *   3. settingsNs is a config carrier (llm-pi-ai and equivalents) — pool;
 *   4. defaultBaseURL is loopback — a local shim owned by the plugin, plugin;
 *   5. settingsNs carries a plugin marker (dsh-connect-*, workbuddy/trae/qoder) —
 *      plugin;
 *   6. anything else — pool. Guessing is never allowed: an unrecognised route
 *      keeps the old behaviour.
 *
 * `hostSupported: false` means the host does not expose
 * `listConfigurableProviders()`, so there is nothing to decide from. Every route
 * then degrades to pool with `decided: false`: callers must not annotate it and
 * must not waive the pool scheduler. This keeps a host without the service
 * behaving exactly as before.
 *
 * @param provider - the route id (exact match, no aliases).
 * @param descriptor - one `listConfigurableProviders()` entry, if the host
 *                     listed this provider.
 * @param hostSupported - whether the host exposes the descriptor service.
 * @param routePolicy - optional `{ [provider]: 'pool' | 'plugin' }` overrides.
 * @returns {{ owner: 'pool'|'plugin', decided: boolean, reason: string,
 *             label: string, ownerNs: string|undefined }}
 */
export function classifyRouteOwner({ provider, descriptor, hostSupported = true, routePolicy } = {}) {
  const id = text(provider)
  const ns = text(descriptor?.settingsNs) || undefined
  const decided = (owner, reason) => ({
    owner,
    decided: true,
    reason,
    label: routeOwnerLabel(owner),
    // The namespace only names an owner when a plugin owns the route; on a
    // pool-owned route it is just the carrier's settings namespace.
    ownerNs: owner === ROUTE_OWNER_PLUGIN ? ns : undefined,
  })

  if (!hostSupported) {
    return { owner: ROUTE_OWNER_POOL, decided: false, reason: 'no-descriptor-service', label: routeOwnerLabel(ROUTE_OWNER_POOL), ownerNs: undefined }
  }
  if (routePolicy !== null && typeof routePolicy === 'object' && !Array.isArray(routePolicy)) {
    const override = routePolicy[id]
    if (override === ROUTE_OWNER_PLUGIN || override === ROUTE_OWNER_POOL) return decided(override, 'override')
  }
  if (BUILTIN_ACCOUNT_PROVIDERS.includes(id)) return decided(ROUTE_OWNER_POOL, 'builtin-account')
  if (isConfigCarrierNamespace(ns)) return decided(ROUTE_OWNER_POOL, 'config-carrier')
  if (isLoopbackBaseURL(descriptor?.defaultBaseURL)) return decided(ROUTE_OWNER_PLUGIN, 'loopback-endpoint')
  if (isPluginNamespace(ns)) return decided(ROUTE_OWNER_PLUGIN, 'plugin-namespace')
  return decided(ROUTE_OWNER_POOL, 'unknown')
}
