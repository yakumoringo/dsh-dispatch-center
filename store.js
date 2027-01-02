/** Durable plugin state: the model pool and the Web UI preferences. */

import { homedir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { mkdir, open, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { normalizePool, splitStationKey, stationKey } from './pool.js'
import { sanitizeCliConfig } from './lib/cli-transport.js'
import { sanitizeRoles } from './lib/roles.js'

/** Absolute path of the state file, inside the DSH home directory. */
export function storePath() {
  return process.env.DSH_DISPATCH_STORE ?? path.join(homedir(), '.dsh', 'dsh-dispatch', 'store.json')
}

/**
 * Absolute path of the local discovery file a WorkBuddy MCP bridge reads:
 * the Web UI loopback port, its per-process token, and a snapshot of the
 * dispatch tool schemas. Sits beside store.json so a test store redirects it.
 */
export function runtimePath() {
  return process.env.DSH_DISPATCH_RUNTIME ?? path.join(path.dirname(storePath()), 'runtime.json')
}

/** Defaults applied when a field is absent from disk. */
export function defaults() {
  return {
    pool: [],
    ui: { autoOpen: true, port: 8791 },
    notes: {},
    pricing: {},
    speed: {},
    throttle: { concurrency: 2, rpm: 30 },
    // Optional per-provider overrides for who schedules the route. Empty means
    // "decide from the host's provider descriptors", which is the default.
    routePolicy: {},
    toolAllow: [], // 空数组 = 不限制
    // 默认角色分配：名称、职责、简短提示词、站点+模型；见 lib/roles.js。
    roles: [],
    // Optional CLI transport: disabled by default; only providers listed under
    // providers use `dsh --profile headless --json` instead of ctx.llm.stream.
    cli: { enabled: false, command: 'dsh', profile: 'headless', providers: {} },
  }
}

/**
 * Keep only usable operator notes: model id -> one trimmed description.
 * Bounded so one page cannot grow the store without limit.
 */
export function sanitizeNotes(raw) {
  const out = {}
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out
  let count = 0
  for (const [key, value] of Object.entries(raw)) {
    if (count >= 500) break
    const model = key.trim()
    if (model === '' || typeof value !== 'string') continue
    const text = value.trim()
    if (text === '') continue
    out[model] = text.length > 2000 ? text.slice(0, 2000) : text
    count += 1
  }
  return out
}

/**
 * Keep only route-owner overrides: provider id -> 'pool' | 'plugin'.
 * Anything else is dropped rather than coerced, and an absent or malformed
 * table reads as "{}", so an old or hand-edited store.json still loads.
 */
export function sanitizeRoutePolicy(raw) {
  const out = {}
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out
  let count = 0
  for (const [key, value] of Object.entries(raw)) {
    if (count >= 500) break
    const provider = typeof key === 'string' ? key.trim() : ''
    if (provider === '') continue
    if (value !== 'pool' && value !== 'plugin') continue
    out[provider] = value
    count += 1
  }
  return out
}

/** Keep up to 200 distinct, non-empty tool names in input order. */
export function sanitizeToolAllow(raw) {
  if (!Array.isArray(raw)) return []
  const names = new Set()
  for (const value of raw) {
    if (typeof value !== 'string') continue
    const name = value.trim()
    if (name === '') continue
    names.add(name)
    if (names.size >= 200) break
  }
  return [...names]
}

/** Clamp the outbound throttle to sane bounds; unknown or broken values fall back. */
export function sanitizeThrottle(raw) {
  const base = defaults().throttle
  // No coercion: true/[8] must not silently become a limit.
  const concurrency = raw?.concurrency
  const rpm = raw?.rpm
  return {
    concurrency: Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 64 ? concurrency : base.concurrency,
    rpm: Number.isInteger(rpm) && rpm >= 1 && rpm <= 6000 ? rpm : base.rpm,
  }
}

/**
 * Keep only station keys of the shape `provider/model`. Anything else (an
 * empty half, a stray slash) is dropped: an unaddressable key can never be
 * shown, so keeping it would only survive as dead weight in the file.
 */
function stationId(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  const { provider, model } = splitStationKey(text)
  if (provider === '' || model === '') return ''
  return stationKey(provider, model)
}

/**
 * Move a table written by 0.15.0 (model id → value) onto per-station keys.
 * A legacy model-wide value becomes the starting value of every station that
 * serves that model, which is exactly the old behaviour; the operator then
 * adjusts each station separately. Legacy keys with no station left are
 * dropped, since the UI has no row to hang them on.
 */
function toStationTable(raw, pool, accept) {
  const out = {}
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out
  const stationsInPool = normalizePool(pool)
  // An empty pool cannot say which stations still exist, so station keys are
  // left alone; a populated one is authoritative and orphaned rows go away.
  const known = new Set(
    stationsInPool.map(entry => stationKey(entry.provider, entry.model)),
  )
  let count = 0
  for (const [key, value] of Object.entries(raw)) {
    const text = typeof key === 'string' ? key.trim() : ''
    if (text === '') continue
    const kept = accept(value)
    if (kept === undefined) continue
    if (text.includes('/')) {
      const id = stationId(text)
      if (id === '') continue
      // A populated pool is authoritative for station keys. A key it does not
      // know may still be a legacy model-wide row whose model id contains `/`
      // (for example `meta/llama-3`), so fall through and try the legacy fan-out.
      if (known.size === 0 || known.has(id)) {
        // The cap stops new rows only: an explicit station row must still be
        // able to overwrite a value an earlier legacy row fanned out to it.
        if (out[id] === undefined) {
          if (count >= 500) continue
          count += 1
        }
        out[id] = kept
        continue
      }
    }
    // Legacy model-wide row: fan it out over that model's stations. A row that
    // carries its own `provider` (0.15.0 speed samples did) names the station
    // that was measured. When that provider is gone the row is still usable if
    // the model has exactly one station (it can only have come from there);
    // otherwise it is dropped, since an unnamed host's latency says nothing
    // about the stations here.
    const stations = stationsInPool.filter(entry => entry.model === text)
    const measured = typeof value?.provider === 'string' ? value.provider.trim() : ''
    let targets = stations
    if (measured !== '') {
      const named = stations.filter(entry => entry.provider === measured)
      targets = named.length > 0 ? named : (stations.length === 1 ? stations : [])
    }
    for (const entry of targets) {
      if (count >= 500) break
      const id = stationKey(entry.provider, entry.model)
      if (out[id] !== undefined) continue
      out[id] = kept
      count += 1
    }
  }
  return out
}

/**
 * Keep only 1–5 star price ratings, keyed by station (`provider/model`).
 * Anything else (0, 6, "3", true) is dropped rather than coerced: a wrong
 * price tier is worse than no tier at all.
 */
export function sanitizePricing(raw, pool = []) {
  return toStationTable(raw, pool, value =>
    Number.isInteger(value) && value >= 1 && value <= 5 ? value : undefined,
  )
}

/** Bounds of one recorded latency sample, in milliseconds. */
const SPEED_MIN_MS = 1
const SPEED_MAX_MS = 600000

/**
 * Keep measured latencies only: station key -> { ms, at }. A record needs a
 * positive integer millisecond value; the timestamp is optional context used
 * by the UI tooltip.
 */
export function sanitizeSpeed(raw, pool = []) {
  return toStationTable(raw, pool, value => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
    const ms = value.ms
    if (!Number.isInteger(ms) || ms < SPEED_MIN_MS || ms > SPEED_MAX_MS) return undefined
    const record = { ms }
    if (typeof value.at === 'string' && value.at !== '') record.at = value.at.slice(0, 40)
    return record
  })
}


/** Merge stored JSON over the defaults, keeping unknown keys. */
function withDefaults(raw) {
  const base = defaults()
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return base
  const pool = Array.isArray(raw.pool) ? raw.pool : base.pool
  const stations = normalizePool(pool)
  return {
    ...base,
    ...raw,
    pool,
    ui: { ...base.ui, ...(raw.ui !== null && typeof raw.ui === 'object' && !Array.isArray(raw.ui) ? raw.ui : {}) },
    notes: sanitizeNotes(raw.notes),
    // Legacy 0.15.0 files key both tables by model id; fan those rows out over
    // the stations that serve the model so no rating or sample is lost.
    pricing: sanitizePricing(raw.pricing, stations),
    speed: sanitizeSpeed(raw.speed, stations),
    throttle: sanitizeThrottle(raw.throttle),
    routePolicy: sanitizeRoutePolicy(raw.routePolicy),
    toolAllow: sanitizeToolAllow(raw.toolAllow),
    roles: sanitizeRoles(raw.roles),
    cli: sanitizeCliConfig(raw.cli),
  }
}

/** Serialize every read-merge-write so concurrent saves cannot interleave. */
let queue = Promise.resolve()
function serialized(work) {
  const next = queue.then(work, work)
  queue = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}

/**
 * Read the state file. A missing file yields the defaults; an unparsable file
 * is moved aside first, so a corrupt store never silently becomes the new
 * baseline that the next save overwrites.
 */
async function readCurrent() {
  let text
  try {
    text = await readFile(storePath(), 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return defaults()
    // Only unreadable content is quarantined. A filesystem error (EISDIR,
    // EACCES, EBUSY…) says nothing about the stored JSON, and moving the file
    // aside would let the next save replace good settings with defaults.
    throw error
  }
  try {
    // PowerShell's UTF8 writers add a BOM; a BOM-prefixed file is still the user's valid JSON, not corruption.
    return withDefaults(JSON.parse(text.replace(/^\uFEFF/, '')))
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    const backup = `${storePath()}.corrupt-${Date.now()}.json`
    try {
      await rename(storePath(), backup)
    } catch (renameError) {
      // A quarantine that failed says nothing about the stored JSON: do not
      // hand out defaults that the next save would write over the only copy.
      const failure = new Error(`unreadable store could not be moved aside to ${backup}: ${renameError?.message ?? renameError}`)
      failure.code = renameError?.code ?? 'STORE_QUARANTINE_FAILED'
      failure.cause = renameError
      throw failure
    }
    console.warn(`[dsh-dispatch] unreadable store moved to ${backup}: ${error?.message ?? error}`)
    return defaults()
  }
}

/**
 * Read the state file.
 * @param seed - optional value written when the file does not exist yet.
 */
export async function readStore(seed) {
  return serialized(async () => {
    const state = await readCurrent()
    if (seed !== undefined) {
      let exists = true
      try {
        await readFile(storePath(), 'utf8')
      } catch (error) {
        // Only a missing file is the first-run case. Any other read error
        // (EACCES, EISDIR, …) must not be mistaken for one and seed over it.
        if (error?.code === 'ENOENT') exists = false
        else throw error
      }
      if (!exists) return write(nextState(state, seed))
    }
    return state
  })
}

/** Read → merge one patch over defaults. */
function nextState(current, patch) {
  const pool = patch?.pool === undefined ? current.pool : patch.pool
  const stations = normalizePool(pool)
  const currentCli = sanitizeCliConfig(current.cli)
  let cli = currentCli
  if (patch?.cli !== undefined) {
    const mergedProviders = { ...currentCli.providers }
    if (patch.cli?.providers && typeof patch.cli.providers === 'object' && !Array.isArray(patch.cli.providers)) {
      for (const [name, value] of Object.entries(patch.cli.providers)) {
        if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
          mergedProviders[name] = { ...(mergedProviders[name] ?? {}), ...value }
        } else {
          mergedProviders[name] = value
        }
      }
    }
    cli = sanitizeCliConfig({
      ...currentCli,
      ...patch.cli,
      providers: mergedProviders,
    })
  }
  return {
    ...current,
    ...patch,
    ui: { ...current.ui, ...(patch?.ui ?? {}) },
    notes: sanitizeNotes(patch?.notes === undefined ? current.notes : patch.notes),
    // Re-sanitise against the *merged* pool: when the pool changes, rows for
    // stations that just disappeared must not linger in the file.
    pricing: sanitizePricing(patch?.pricing === undefined ? current.pricing : patch.pricing, stations),
    speed: sanitizeSpeed(patch?.speed === undefined ? current.speed : patch.speed, stations),
    throttle: sanitizeThrottle(patch?.throttle === undefined ? current.throttle : patch.throttle),
    routePolicy: sanitizeRoutePolicy(patch?.routePolicy === undefined ? current.routePolicy : patch.routePolicy),
    toolAllow: sanitizeToolAllow(patch?.toolAllow === undefined ? current.toolAllow : patch.toolAllow),
    roles: sanitizeRoles(patch?.roles === undefined ? current.roles : patch.roles),
    cli,
  }
}

/** Write the fully merged state with an atomic replace, then flush. */
async function write(next) {
  const file = storePath()
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  const text = `${JSON.stringify(next, null, 2)}\n`
  const handle = await open(tmp, 'w')
  try {
    await handle.writeFile(text, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  try {
    await rename(tmp, file)
  } catch (error) {
    await writeFile(`${file}.unmerged-${Date.now()}.json`, text, 'utf8').catch(() => {})
    throw error
  }
  const dir = await open(path.dirname(file), 'r').catch(() => undefined)
  if (dir !== undefined) {
    await dir.sync().catch(() => {})
    await dir.close().catch(() => {})
  }
  return next
}

/**
 * Merge one patch into the state file with an atomic replace.
 * @param patch - partial state; `ui` merges one level deep, `notes` replaces
 *                the whole table (callers that update one model use updateNote).
 */
export async function writeStore(patch) {
  return serialized(async () => write(nextState(await readCurrent(), patch)))
}

/**
 * Set or delete one operator note, merging against the freshest on-disk copy,
 * so two open pages editing different models cannot clobber each other.
 * @param model - provider-visible model id.
 * @param text - the note; null or an empty string removes it.
 */
export async function updateNote(model, text) {
  return serialized(async () => {
    const current = await readCurrent()
    const notes = { ...current.notes }
    if (text === null || text === '') delete notes[model]
    else notes[model] = text
    return write(nextState(current, { notes }))
  })
}

/**
 * Resolve a caller's target into station keys. A `{ provider, model }` pair
 * names one station and must exist in the pool; a bare model id (no provider)
 * fans out over every station serving that model, which is what a 0.15.0 page
 * still open in a tab sends. An unknown station yields no keys, so the caller
 * refuses the write instead of storing a row nothing can display.
 */
function stationTargets(target, pool) {
  if (target === null || typeof target !== 'object') return []
  const model = typeof target.model === 'string' ? target.model.trim() : ''
  if (model === '') return []
  const stations = normalizePool(pool)
  const provider = typeof target.provider === 'string' ? target.provider.trim() : ''
  if (provider !== '') {
    const key = stationKey(provider, model)
    return stations.some(entry => stationKey(entry.provider, entry.model) === key) ? [key] : []
  }
  return stations.filter(entry => entry.model === model).map(entry => stationKey(entry.provider, entry.model))
}

/**
 * Set or delete one route-owner override, merging against the freshest on-disk
 * copy. `provider` is the host's route id; `owner` is 'pool', 'plugin', or
 * null/'' to drop the override and fall back to the automatic decision.
 */
export async function updateRouteOwner(provider, owner) {
  return serialized(async () => {
    const current = await readCurrent()
    const routePolicy = { ...sanitizeRoutePolicy(current.routePolicy) }
    const id = typeof provider === 'string' ? provider.trim() : ''
    if (id === '') throw new Error('provider must be a non-empty string')
    if (id.length > 200) throw new Error('provider must be at most 200 characters')
    if (owner === null || owner === undefined || owner === '') delete routePolicy[id]
    else if (owner !== 'pool' && owner !== 'plugin') throw new Error('owner must be "pool", "plugin" or null')
    else routePolicy[id] = owner
    return write(nextState(current, { routePolicy }))
  })
}

/**
 * Set or delete one price tier, merging against the freshest on-disk copy.
 * @param target - { provider, model } naming one station; provider may be
 *                 empty to apply to every station of that model.
 * @param stars - 1..5, or 0/null to clear the rating.
 */
export async function updatePricing(target, stars) {
  return serialized(async () => {
    const current = await readCurrent()
    const pricing = { ...current.pricing }
    const keys = stationTargets(target, current.pool)
    if (keys.length === 0) throw new Error('pricing needs a station (provider + model) present in the pool')
    const rating = Number.isInteger(stars) && stars >= 1 && stars <= 5 ? stars : 0
    for (const key of keys) {
      if (rating === 0) delete pricing[key]
      else pricing[key] = rating
    }
    return write(nextState(current, { pricing }))
  })
}

/**
 * Record one latency sample, merging against the freshest on-disk copy.
 * @param target - { provider, model } naming the station that was measured;
 *                 provider may be empty to write every station of that model.
 * @param record - { ms, at? }; null removes the sample.
 */
export async function updateSpeed(target, record) {
  return serialized(async () => {
    const current = await readCurrent()
    const speed = { ...current.speed }
    const keys = stationTargets(target, current.pool)
    if (keys.length === 0) throw new Error('speed needs a station (provider + model) present in the pool')
    if (record === null || record === undefined) {
      for (const key of keys) delete speed[key]
    } else {
      const ms = record.ms
      if (!Number.isInteger(ms) || ms < SPEED_MIN_MS || ms > SPEED_MAX_MS) {
        throw new Error(`speed ms must be an integer between ${SPEED_MIN_MS} and ${SPEED_MAX_MS}`)
      }
      const at = typeof record.at === 'string' ? record.at.slice(0, 40) : new Date().toISOString()
      for (const key of keys) speed[key] = { ms, at }
    }
    return write(nextState(current, { speed }))
  })
}
