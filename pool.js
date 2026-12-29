/**
 * 模型号池：按「模型」分组的站点优先级表。
 * 列表里越靠前的站点，被派发时越优先；配置由 store.js 持久化。
 */

/** Rebuild the pool from stored config, dropping malformed and duplicate entries. */
export function normalizePool(raw) {
  if (!Array.isArray(raw)) return []
  const seen = new Set()
  const entries = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const provider = typeof item.provider === 'string' ? item.provider.trim() : ''
    const model = typeof item.model === 'string' ? item.model.trim() : ''
    if (provider === '' || model === '') continue
    const key = `${provider}\u0000${model}`
    if (seen.has(key)) continue
    seen.add(key)
    entries.push({ provider, model, enabled: item.enabled !== false })
  }
  return groupByModel(entries)
}

/**
 * Keep each model's stations contiguous, in stored order.
 * Contiguity is what makes a drag inside one group safe on the flat list.
 */
export function groupByModel(entries) {
  const order = []
  const buckets = new Map()
  for (const entry of entries) {
    let bucket = buckets.get(entry.model)
    if (bucket === undefined) {
      bucket = []
      buckets.set(entry.model, bucket)
      order.push(entry.model)
    }
    bucket.push(entry)
  }
  return order.flatMap(model => buckets.get(model))
}

/**
 * Stable key for one station: `provider/model`.
 * Operator fields (price tier, latency sample) hang off a station, not a model,
 * because the same model id can be served by stations of very different cost
 * and speed. Provider ids are route ids and carry no slash.
 */
export function stationKey(provider, model) {
  return `${provider}/${model}`
}

/** Split a station key back into its parts; malformed keys yield empty parts. */
export function splitStationKey(key) {
  if (typeof key !== 'string') return { provider: '', model: '' }
  const at = key.indexOf('/')
  if (at <= 0) return { provider: '', model: key.trim() }
  return { provider: key.slice(0, at), model: key.slice(at + 1).trim() }
}

/** Enabled stations of one model, most preferred first. */
export function rankedEntries(entries, model) {
  const ranked = []
  entries.forEach((entry, index) => {
    if (entry.model === model && entry.enabled) ranked.push({ entry, index })
  })
  ranked.sort((left, right) => left.index - right.index)
  return ranked.map(item => item.entry)
}

/** Enabled stations of one model, most preferred first. */
export function candidatesForModel(entries, model) {
  return rankedEntries(entries, model)
}

/** The station the pool names first for this model, if any. */
export function providerForModel(entries, model) {
  const [first] = rankedEntries(entries, model)
  return first?.provider
}

/**
 * Mutable in-memory pool owned by one plugin instance.
 * The Web UI writes `entries` directly; the dispatch tool reads it live.
 */
export function createPoolState(initial) {
  let entries = normalizePool(initial)
  return {
    get entries() {
      return entries
    },
    set entries(next) {
      entries = normalizePool(next)
    },
  }
}
