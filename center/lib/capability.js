/** 账本能力清单的渲染与采集；纯函数在前，数据采集在后。 */

import { normalizePool } from '../../pool.js'

/** 调度中心自身允许的并发派发数（规格固定值）。 */
export const CENTER_CONCURRENCY = 2

/** 速度采样超过 24 小时视为陈旧。 */
export const SPEED_STALE_MS = 24 * 60 * 60 * 1000

/** 与 dsh-dispatch/pool.js 的 stationKey 保持一致：provider/model。 */
export function stationKey(provider, model) {
  return `${provider}/${model}`
}

function toDate(value) {
  if (value instanceof Date) return value
  if (typeof value === 'number') return new Date(value)
  return new Date()
}

function describeError(error) {
  const message = error?.message || String(error)
  return message.length > 200 ? `${message.slice(0, 200)}…` : message
}

function parseAt(value) {
  if (!value) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

/** 无采样时间或时间不可解析时视为未知，不标陈旧。 */
export function isSpeedStale(sample, now = new Date(), ttl = SPEED_STALE_MS) {
  const at = parseAt(sample?.at)
  if (at === null) return false
  return toDate(now).getTime() - at > ttl
}

/** 速度条目的如实写法：原值、毫秒、采样时间与新鲜度。 */
export function formatSpeedEntry(sample, now = new Date()) {
  if (!sample || typeof sample.ms !== 'number' || !Number.isFinite(sample.ms)) return '未采样'
  const at = parseAt(sample.at)
  if (at === null) return `原值 ${sample.ms} ms · 采样时间未知`
  const state = isSpeedStale(sample, now) ? '陈旧（超过 24 小时）' : '新鲜'
  return `原值 ${sample.ms} ms · 采样 ${new Date(at).toISOString()} · ${state}`
}

export function escapeCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

function ratingText(store, key) {
  const value = store?.pricing?.[key]
  return typeof value === 'number' && value >= 1 ? `${value} 星` : '未评级'
}

function routeRows(routes, store, now) {
  return routes
    .map((route) => {
      const speed = formatSpeedEntry(store?.speed?.[route.key], now)
      return `| ${escapeCell(route.key)} | ${ratingText(store, route.key)} | ${speed} | ${route.owner === 'plugin' ? '插件自有' : '参与派发'} |`
    })
    .join('\n')
}

function routeTable(routes, store, now) {
  return [
    '| 站点 | 星级 | 速度 | 备注 |',
    '| --- | --- | --- | --- |',
    routeRows(routes, store, now),
  ].join('\n')
}

function buildRoutes(store, owners) {
  return normalizePool(store?.pool)
    .filter((station) => station.enabled !== false)
    .map((station) => {
      const key = stationKey(station.provider, station.model)
      return { key, owner: owners?.[key] === 'plugin' ? 'plugin' : 'pool' }
    })
}

function renderRouteSection({ store, storeError, routes, excluded, now }) {
  const lines = ['## 可用路由', '']
  if (storeError) {
    lines.push(`速度/星级数据不可用：${storeError}`, '')
  }
  if (!store) {
    lines.push('路由数据不可用，无法列出可派发站点。', '')
    return lines
  }

  const visible = routes.filter((route) => !excluded.includes(route.key))
  const poolRoutes = visible.filter((route) => route.owner !== 'plugin')
  const pluginRoutes = visible.filter((route) => route.owner === 'plugin')
  const disabled = normalizePool(store?.pool).filter((station) => station.enabled === false).length

  if (poolRoutes.length === 0) {
    lines.push('号池为空，没有可派发的站点。', '')
  } else {
    lines.push(routeTable(poolRoutes, store, now), '')
  }
  if (excluded.length > 0) {
    lines.push(`本会话模型不参与派发：${excluded.join('、')}（同 provider+model）`, '')
  }
  if (pluginRoutes.length > 0) {
    lines.push('### 插件自有路由（不计入号池限流）', '', routeTable(pluginRoutes, store, now), '')
  }
  if (disabled > 0) {
    lines.push(`另有 ${disabled} 个已停用站点，不参与派发。`, '')
  }
  return lines
}

function renderToolSection({ toolGroups, toolError }) {
  const lines = ['## 可见工具分组（权限查询 full 预设的实际解析）', '']
  if (!toolGroups || toolGroups.length === 0) {
    lines.push(`未能解析可见工具${toolError ? `：${toolError}` : '（本会话没有可用工具）'}`, '')
    return lines
  }
  for (const group of toolGroups) {
    lines.push(`### ${group.label}`, group.names.join('、'), '')
  }
  return lines
}

function renderThrottleSection({ throttle, ownerCount }) {
  const value = throttle ?? {}
  const concurrency = typeof value.concurrency === 'number' ? value.concurrency : 2
  const rpm = typeof value.rpm === 'number' ? value.rpm : 30
  const cooldownMs = typeof value.cooldownMs === 'number' ? value.cooldownMs : 60_000
  const maxCooldownMs = typeof value.maxCooldownMs === 'number' ? value.maxCooldownMs : 900_000
  return [
    '## 调度约束',
    '',
    `- 中心自身并发上限：${CENTER_CONCURRENCY}`,
    `- 站点限流并发：${concurrency}（号池持久化覆盖值；号池默认并发 2、每分钟 30）`,
    `- 每分钟请求数：${rpm}`,
    `- 429 冷却时长：${cooldownMs} ms（上限 ${maxCooldownMs} ms）`,
    `- 插件自有路由不计入号池限流（插件自有 ${ownerCount} 条）`,
    '',
  ]
}

function renderSessionSection({ sessionModel, excluded }) {
  const lines = ['## 本会话模型', '']
  if (!sessionModel) {
    lines.push('未能确定本会话模型，候选未剔除。', '')
    return lines
  }
  lines.push(`- provider：${sessionModel.provider}`, `- model：${sessionModel.model}`)
  if (excluded.length > 0) {
    lines.push(`- 本会话模型不参与派发：${excluded.join('、')}`)
  }
  lines.push('')
  return lines
}

/**
 * 渲染能力清单。所有数据都由调用方采集后传入，方便用假数据验证。
 */
export function renderCapabilityMarkdown(model) {
  const now = toDate(model.now)
  const store = model.store ?? null
  const storeError = model.storeError ?? null
  const routes = buildRoutes(store, model.owners)
  const excluded = Array.isArray(model.excluded) ? model.excluded : []
  const ownerCount = routes.filter((route) => route.owner === 'plugin').length

  const lines = [
    '# 能力清单',
    '',
    `> 调度中心账本快照，由 center_prepare 生成；只读参考，不参与派发决策。生成时间：${now.toISOString()}`,
    '',
    ...renderRouteSection({ store, storeError, routes, excluded, now }),
    ...renderToolSection({ toolGroups: model.toolGroups, toolError: model.toolError }),
    ...renderThrottleSection({ throttle: store?.throttle, ownerCount }),
    ...renderSessionSection({ sessionModel: model.sessionModel, excluded }),
  ]

  if (Array.isArray(model.warnings) && model.warnings.length > 0) {
    lines.push('## 数据告警', '', ...model.warnings.map((item) => `- ${item}`), '')
  }
  return lines.join('\n')
}

/**
 * 总指挥文件：宪法 + 固定系统提示段。
 * 目标与约束按用户原话写入，不做改写。
 */
export function renderCommanderMarkdown({ goal, constraints, now = new Date() }) {
  const stamp = toDate(now).toISOString()
  return [
    '# 总指挥',
    '',
    `> 本文件是调度中心的宪法，由 center_prepare 刷新；重写前旧版本保留为 .bak-<时间戳>。生成时间：${stamp}`,
    '',
    '## 目标',
    '',
    goal.trim() || '（未提供）',
    '',
    '## 约束',
    '',
    constraints.trim() || '（未提供）',
    '',
    '## 固定系统提示',
    '',
    '你是本任务的总指挥。派发任务时，把本文件的目标与约束原样交给执行者；执行者的结果先回到账本，再进入验收。',
    '',
    '- 派发前先读 `能力清单.md`，确认可用路由与调度约束。',
    '- 不把本会话自己的模型派给自己。',
    '- 账本只写 `.dispatch-center/`，不改宿主 profile 与插件源码。',
    '',
  ].join('\n')
}

/** 从工具执行上下文里取当前会话模型；取不到返回 null，由调用方降级。 */
export function resolveSessionModel(exec) {
  const agent = exec?.agent
  try {
    const current = agent?.model?.current?.()
    if (current?.provider && current?.model) {
      return { provider: current.provider, model: current.model }
    }
  } catch {
    // 投影未就绪时回退到构造参数。
  }
  const options = agent?.options
  if (options?.provider && options?.model) {
    return { provider: options.provider, model: options.model }
  }
  return null
}

/**
 * 采集能力清单所需数据。deps 由 index.js 的 loadDispatchDeps 提供；
 * 任何一路失败都降级为文字说明，不向外抛。
 */
export async function collectCapability({ ctx, exec, now = new Date(), deps = {} }) {
  const warnings = []
  let store = null
  let storeError = null
  try {
    if (typeof deps.readStore !== 'function') throw new Error(deps.error || '调度插件数据模块不可用')
    store = await deps.readStore()
  } catch (error) {
    storeError = describeError(error)
    warnings.push(`号池数据读取失败：${storeError}`)
  }

  const allow = Array.isArray(store?.toolAllow) ? store.toolAllow : []
  let toolGroups = []
  let toolError = null
  if (typeof deps.resolveDispatchTools !== 'function') {
    toolError = deps.error || '调度插件工具解析不可用'
  } else {
    try {
      const full = deps.resolveDispatchTools(ctx, exec, 'full', { allow })
      const read = deps.resolveDispatchTools(ctx, exec, 'read', { allow })
      const write = deps.resolveDispatchTools(ctx, exec, 'write', { allow })
      const fullNames = Array.isArray(full?.names) ? full.names : []
      const readNames = Array.isArray(read?.names) ? read.names : []
      const writeNames = Array.isArray(write?.names) ? write.names : []
      const readSet = new Set(readNames)
      const writeSet = new Set(writeNames.filter((name) => !readSet.has(name)))
      const rest = fullNames.filter((name) => !readSet.has(name) && !writeSet.has(name))
      toolGroups = [
        { label: 'read 组', names: readNames },
        { label: 'write 组', names: [...writeSet] },
        { label: '其它', names: rest },
      ].filter((group) => group.names.length > 0)
      if (fullNames.length === 0) toolError = '权限查询没有返回可见工具'
    } catch (error) {
      toolError = describeError(error)
      warnings.push(`工具分组解析失败：${toolError}`)
    }
  }

  let owners = null
  let ownerError = null
  if (store && typeof deps.routeOwnerOf === 'function' && typeof deps.configurableRoutes === 'function') {
    try {
      const descriptors = deps.configurableRoutes(ctx)
      if (descriptors === undefined) {
        warnings.push('路由归属不可用（ctx.llm 未就绪），插件自有路由按 0 条计')
      }
      owners = {}
      for (const station of normalizePool(store.pool)) {
        const owner = deps.routeOwnerOf(station.provider, descriptors, store.routePolicy)?.owner
        owners[stationKey(station.provider, station.model)] = owner === 'plugin' ? 'plugin' : 'pool'
      }
    } catch (error) {
      ownerError = describeError(error)
      warnings.push(`路由归属判断失败：${ownerError}`)
    }
  } else if (store) {
    ownerError = deps.error || '路由归属数据不可用'
  }

  const sessionModel = resolveSessionModel(exec)
  const excluded = []
  if (sessionModel && store) {
    const provider = typeof sessionModel.provider === 'string' ? sessionModel.provider.trim() : ''
    const model = typeof sessionModel.model === 'string' ? sessionModel.model.trim() : ''
    for (const station of normalizePool(store.pool)) {
      if (station.provider === provider && station.model === model) {
        excluded.push(stationKey(station.provider, station.model))
      }
    }
  }

  return {
    now: toDate(now),
    store,
    storeError,
    owners,
    ownerError,
    toolGroups,
    toolError,
    sessionModel,
    excluded,
    warnings,
  }
}