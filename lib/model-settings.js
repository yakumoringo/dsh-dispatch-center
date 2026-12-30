/**
 * The 模型 page backend: read and edit the model rows that live in DSH
 * settings (`设置 → 模型`).
 *
 * There is no private copy of the model list: every read projects the live
 * settings document through `settings.describe()`, and every write goes back
 * through `settings.mutate()`, which is the same document the native settings
 * page edits. That keeps the two surfaces in sync by construction — a change
 * made in one shows up in the other after the plugin entry reloads.
 *
 * Only routes the host marks configurable (`llm.listConfigurableProviders()`)
 * and whose settings namespace is present are editable. Directory-only routes
 * (a model that exists on a route but has no settings row) are listed as
 * read-only so the page can still explain why a route is missing from the pool.
 */

/** Upper bounds kept in one place, mirrored by the HTTP layer. */
export const MODEL_NAME_LIMIT = 100
export const MODEL_DESCRIPTION_LIMIT = 1000

/** Trim a form value to a string; anything else becomes ''. */
function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** A request problem with an HTTP status attached, so the UI can say 409 vs 400. */
export function problem(statusCode, message) {
  const error = new Error(message)
  error.statusCode = statusCode
  return error
}

/**
 * Read the model rows out of one settings form value.
 *
 * Two shapes are supported, matching the host's two configurable LLM plugins:
 * a single-route form carries `models` at the top level (`llm-deepseek`), and a
 * multi-route form carries `providers[<route>].models` (`llm-pi-ai`).
 * @returns `{ path, list }` — the config path to write and the current array.
 */
function modelsOf(row, provider) {
  const value = row?.value
  if (value === null || typeof value !== 'object') return undefined
  const providers = value.providers
  if (providers !== null && typeof providers === 'object' && !Array.isArray(providers)) {
    const exact = providers[provider]
    if (Array.isArray(exact?.models)) {
      return { path: ['providers', provider, 'models'], list: exact.models }
    }
    // One namespace can back several routes. Never borrow another route's models
    // or write path: a missing exact key means this route has no settings row.
    return undefined
  }
  if (Array.isArray(value.models)) return { path: ['models'], list: value.models }
  return undefined
}

/**
 * Build the 模型 page service around one plugin context.
 * @param ctx - the plugin's Cordis context, for `llm` and `settings`.
 * @param options.readPool - async () => the durable store, for pool enablement.
 * @param options.getSettings - optional getter for the settings service; lets
 *                              the plugin capture it via ctx.inject(['settings']).
 * @returns `{ list, save }`. Both throw when the host has no settings service.
 */
export function createModelAdmin(ctx, { readPool, getSettings } = {}) {
  let injectedSettings
  if (typeof ctx?.inject === 'function') {
    try {
      ctx.inject(['settings'], (sctx) => {
        const service = sctx?.settings
        injectedSettings = service
        if (typeof sctx?.effect === 'function') {
          sctx.effect(() => () => {
            if (injectedSettings === service) injectedSettings = undefined
          })
        }
      })
    } catch {
      // Older hosts without ctx.inject use the direct/get fallbacks below.
    }
  }

  /** The settings service, when this host exposes it. */
  function settingsService() {
    try {
      const provided = typeof getSettings === 'function' ? getSettings() : undefined
      const service = provided ?? injectedSettings
      if (service !== undefined && service !== null) return service
    } catch {
      // Reading an undeclared service can throw in a stricter host; fall through.
    }
    try {
      const service = ctx?.settings
      if (service !== undefined && service !== null) return service
    } catch {
      // Fall through to the explicit unavailable error below.
    }
    try {
      const service = typeof ctx?.get === 'function' ? ctx.get('settings') : undefined
      if (service !== undefined && service !== null) return service
    } catch {
      // Fall through to the explicit unavailable error below.
    }
    return undefined
  }

  function requireSettings() {
    const service = settingsService()
    if (service === undefined || typeof service.describe !== 'function' || typeof service.mutate !== 'function') {
      throw problem(503, '模型页需要 DSH 的设置服务（settings），这个宿主上没有')
    }
    return service
  }

  /** Host-declared configurable routes, keyed by route id. */
  function descriptors() {
    let listed
    try {
      listed = ctx?.llm?.listConfigurableProviders?.()
    } catch {
      listed = undefined
    }
    const map = new Map()
    for (const item of Array.isArray(listed) ? listed : []) {
      const id = text(item?.provider)
      if (id !== '') map.set(id, item)
    }
    return map
  }

  /** Route names from the host catalog, so every row can carry a readable site. */
  function routeNames() {
    let listed
    try {
      listed = ctx?.llm?.listProviders?.()
    } catch {
      listed = undefined
    }
    const map = new Map()
    for (const item of Array.isArray(listed) ? listed : []) {
      const id = text(item?.id)
      if (id !== '') map.set(id, text(item?.name) || id)
    }
    return map
  }

  /** The settings namespace that owns one route, or ''. */
  function namespaceOf(routeId, declared) {
    const descriptor = declared.get(routeId)
    return text(descriptor?.settingsNs)
  }

  /**
   * Resolve the namespace that owns one route. A declared descriptor wins;
   * otherwise scan the live rows for the shape that actually contains the
   * route, so a dict-discovered route round-trips instead of guessing `llm-*`.
   */
  function resolveNamespace(rows, provider, declared) {
    const declaredNs = namespaceOf(provider, declared)
    if (declaredNs !== '') return declaredNs
    for (const row of Array.isArray(rows) ? rows : []) {
      const ns = text(row?.ns)
      if (ns === '') continue
      const value = row?.value
      if (value === null || typeof value !== 'object') continue
      const dict = value.providers
      if (dict !== null && typeof dict === 'object' && !Array.isArray(dict) && dict[provider] !== undefined) return ns
      if (Array.isArray(value.models) && (ns === `llm-${provider}` || ns === provider)) return ns
    }
    return provider.startsWith('llm-') ? provider : `llm-${provider}`
  }

  /**
   * List every route with its model rows, merging the settings document with
   * the pool (for enabled state) and the host catalog (for names).
   */
  async function list() {
    const settings = requireSettings()
    const rows = await settings.describe({ redactSecrets: true })
    const found = Array.isArray(rows) ? rows : []
    const declared = descriptors()
    const names = routeNames()
    const stored = readPool === undefined ? { pool: [] } : await readPool()
    const pool = Array.isArray(stored?.pool) ? stored.pool : []
    const enabled = new Set(
      pool.filter(entry => entry?.enabled !== false).map(entry => `${text(entry?.provider)}/${text(entry?.model)}`),
    )
    const inPool = new Set(pool.map(entry => `${text(entry?.provider)}/${text(entry?.model)}`))

    /** @type {Map<string, { provider: string, name: string, source: string, ns?: string, writable: boolean, models: Map<string, object> }>} */
    const routes = new Map()
    const ensureRoute = (provider, source) => {
      let route = routes.get(provider)
      if (route === undefined) {
        route = {
          provider,
          name: names.get(provider) ?? provider,
          source,
          ns: undefined,
          writable: false,
          models: new Map(),
        }
        routes.set(provider, route)
      }
      return route
    }

    /**
     * Route ids a settings row can name. One namespace may back several routes
     * (`llm-pi-ai` keys `providers` by provider id), so every candidate is
     * projected instead of only the first descriptor that matches.
     */
    const providersOf = (ns, row) => {
      const ids = [...declared.entries()]
        .filter(([, item]) => text(item?.settingsNs) === ns)
        .map(([id]) => id)
      const dict = row?.value?.providers
      if (dict !== null && typeof dict === 'object' && !Array.isArray(dict)) {
        for (const key of Object.keys(dict)) if (!ids.includes(key)) ids.push(key)
      }
      if (ids.length === 0) ids.push(ns.startsWith('llm-') ? ns.slice(4) : ns)
      return ids
    }

    for (const row of found) {
      const ns = text(row?.ns)
      if (ns === '') continue
      for (const provider of providersOf(ns, row)) {
        const listed = modelsOf(row, provider)
        if (listed === undefined) continue
        const route = ensureRoute(provider, 'settings')
        route.source = 'settings'
        route.ns = ns
        route.revision = row.revision
        route.writable = true
        for (const item of listed.list) {
          const id = text(item?.id)
          if (id === '') continue
          route.models.set(id, {
            id,
            name: text(item?.name) || id,
            description: text(item?.description),
            enabled: enabled.has(`${provider}/${id}`),
            inPool: inPool.has(`${provider}/${id}`),
            editable: true,
            source: 'settings',
          })
        }
      }
    }

    for (const entry of pool) {
      const provider = text(entry?.provider)
      const model = text(entry?.model)
      if (provider === '' || model === '') continue
      const route = ensureRoute(provider, 'pool')
      if (!route.models.has(model)) {
        route.models.set(model, {
          id: model,
          name: model,
          description: '',
          enabled: enabled.has(`${provider}/${model}`),
          inPool: true,
          editable: false,
          source: 'pool',
        })
      }
    }

    return {
      routes: [...routes.values()]
        .map(route => ({
          ...route,
          models: [...route.models.values()].sort((a, b) => a.id.localeCompare(b.id, 'en')),
        }))
        .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN')),
      generatedAt: new Date().toISOString(),
    }
  }

  /**
   * Write one model row's display name and description to its settings form.
   * @param input - `{ provider, model, name, description }`; empty strings clear.
   * @returns `{ ok, provider, model, ns }`.
   * @throws a 4xx `problem()` on bad input, an unknown route, a missing model,
   *         or a revision conflict (409).
   */
  async function save(input = {}) {
    const settings = requireSettings()
    const provider = text(input.provider)
    const model = text(input.model)
    const name = text(input.name)
    const description = text(input.description)
    if (provider === '') throw problem(400, 'provider must be a non-empty string')
    if (model === '') throw problem(400, 'model must be a non-empty string')
    if (name.length > MODEL_NAME_LIMIT) throw problem(400, `name must be at most ${MODEL_NAME_LIMIT} characters`)
    if (description.length > MODEL_DESCRIPTION_LIMIT) {
      throw problem(400, `description must be at most ${MODEL_DESCRIPTION_LIMIT} characters`)
    }

    const declared = descriptors()
    const rows = await settings.describe({ redactSecrets: true })
    // Resolve the namespace the same way `list()` projects it, so "editable" in
    // the UI and "accepted" here cannot disagree — including dict-only routes.
    const ns = resolveNamespace(rows, provider, declared)
    if (ns === '') {
      throw problem(404, `站点「${provider}」不在 DSH 设置 → 模型里；模型页只编辑设置中的模型`)
    }

    const row = (Array.isArray(rows) ? rows : []).find(item => text(item?.ns) === ns)
    if (row === undefined) throw problem(404, `设置里找不到「${ns}」这一项`)

    const located = modelsOf(row, provider)
    if (located === undefined) throw problem(404, `设置里找不到模型「${model}」`)
    const index = located.list.findIndex(item => text(item?.id) === model)
    if (index === -1) throw problem(404, `设置里找不到模型「${model}」`)

    const current = located.list[index]
    const next = { ...(current !== null && typeof current === 'object' ? current : { id: model }) }
    // `name` is display text: omit it when empty so the row falls back to the id.
    if (name === '') delete next.name
    else next.name = name
    if (description === '') delete next.description
    else next.description = description

    const changed = located.list.slice()
    changed[index] = next
    // An explicit revision is the row the editor opened on: using it makes the
    // host reject a save that would overwrite an edit made elsewhere meanwhile.
    // Without one, fall back to the latest revision (last-writer-wins, as before).
    const revision = Number.isInteger(input.revision) ? input.revision : row.revision
    let written = null
    try {
      written = await settings.mutate(ns, [{ op: 'set', path: located.path, value: changed }], revision)
    } catch (error) {
      const conflict = error?.code === 'SETTINGS_CONFLICT'
        || error?.name === 'SettingsConflictError'
        || /conflict|revision/i.test(String(error?.message ?? ''))
      if (conflict) {
        throw problem(409, `设置已被别处修改（期望版本 ${error?.expected ?? row.revision}），请重新读取后再试`)
      }
      throw error
    }
    // Hand the post-write revision back so an editor that kept a newer draft can
    // move its base forward without skipping another writer's conflict check.
    const nextRevision = Number.isInteger(written?.revision) ? written.revision : null
    return { ok: true, provider, model, ns, revision: nextRevision }
  }

  return { list, save }
}
