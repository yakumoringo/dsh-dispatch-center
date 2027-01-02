/**
 * 票 07 —— 「在真实 DSH 会话里能用」的端到端验收脚本（可重复运行）。
 *
 * 跑法（在仓库根下）：
 *   node center/test/live/live-acceptance.mjs
 *
 * 本脚本只做三件事：
 *   1) 用真的插件入口 apply(ctx) 装配进一个最小 ctx（工具注册 / 权限查询 / effect / logger），
 *      断言四个 center_* 工具真的注册出来——不伪造 apply 的内部实现；
 *   2) 用真的号池数据（~/.dsh/dsh-dispatch/store.json，只读）生成一次能力清单，
 *      并在临时目录跑「派发单 → 逐个任务记录 → _plan.md 收口 → center_status 对账」；
 *   3) 用插件自己的队列/限流代码验证并发、排队、429 冷却的行为。
 *
 * 明确不做的（写成 skipped，见文件末尾的人工清单）：
 *   - 在 GUI 里新开一个真 dispatcher 会话、让模型列出 center_* 工具；
 *   - 真打模型 API 制造一次 429；
 *   - 重启宿主 / 用 plugin_manager 重装插件。
 *
 * 约束：所有写入都在系统临时目录 + 本目录；号池与 profile 只读；不碰仓库 .scratch/。
 */

import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, realpath, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { apply, name as pluginName } from '../../index.js'
import { CENTER_CONCURRENCY, SPEED_STALE_MS, stationKey } from '../../lib/capability.js'
import { createCenterPrepareTool } from '../../lib/center-prepare.js'
import { loadDispatchDeps } from '../../lib/dispatch-deps.js'
import { FILE_PLAN } from '../../lib/ledger.js'
import { createThrottle, THROTTLE_DEFAULTS, ThrottleCoolingError } from '../../../lib/throttle.js'

const HERE = dirname(fileURLToPath(import.meta.url))
/** center 子目录；本文件的 `..` 链：center/test/live → center。 */
const CENTER_DIR = resolve(HERE, '..', '..')
/** 包根：`dsh-dispatch-center` 的 link 目标与 cordis.patch.yml 都在这里。 */
const PLUGIN_DIR = resolve(CENTER_DIR, '..')
const ENV_NAME = 'DSH_DISPATCH_CENTER_DIR'

/** 最小 ctx 里「本会话可见」的工具：权限查询 full 预设就从这个列表里解析。 */
const VISIBLE_TOOLS = [
  'read',
  'grep',
  'glob',
  'web_fetch',
  'web_search',
  'write',
  'edit',
  'bash',
  'pwsh',
  'job_list',
  'job_output',
  'todo_write',
  'center_prepare',
  'center_validate',
  'center_record',
  'center_status',
  'dispatch_model',
  'run_code',
]

const TMP_ROOTS = []
const PREVIOUS_LEDGER_ENV = process.env[ENV_NAME]

after(async () => {
  if (PREVIOUS_LEDGER_ENV === undefined) delete process.env[ENV_NAME]
  else process.env[ENV_NAME] = PREVIOUS_LEDGER_ENV
  for (const root of TMP_ROOTS) await rm(root, { recursive: true, force: true })
})

async function tempRoot(tag) {
  const dir = await mkdtemp(join(tmpdir(), `dsh-live-${tag}-`))
  TMP_ROOTS.push(dir)
  return dir
}

/** 记录一次 apply 里真实发生的注册/服务调用，供断言。 */
function createLiveCtx() {
  const registrations = []
  const disposers = []
  const logs = []
  const schemas = VISIBLE_TOOLS.map((name) => ({
    name,
    description: `测试可见工具 ${name}`,
    parameters: { type: 'object', properties: {} },
  }))

  const ctx = {
    tools: {
      register(tool, label) {
        registrations.push({ tool, label })
        return () => {
          const index = registrations.findIndex((item) => item.tool === tool)
          if (index >= 0) registrations.splice(index, 1)
        }
      },
      schemas() {
        return schemas
      },
    },
    effect(register) {
      const dispose = register()
      disposers.push(dispose)
      return dispose
    },
    logger: {
      info(message) {
        logs.push(String(message))
      },
      warn() {},
      error() {},
    },
  }
  return { ctx, registrations, disposers, logs }
}

/** 真装配：import 真模块 → apply(ctx) → 按工具名取回注册结果。 */
function assembleLive() {
  const live = createLiveCtx()
  apply(live.ctx)
  const tools = Object.fromEntries(live.registrations.map(({ tool, label }) => [tool.name, { tool, label }]))
  return { ...live, tools }
}

function disposeLive(live) {
  for (const dispose of [...live.disposers].reverse()) {
    if (typeof dispose === 'function') dispose()
  }
}

function chinese(text, what) {
  assert.match(String(text ?? ''), /[\u4e00-\u9fa5]/, `${what} 应该是中文说明`)
}

/** 打印一条真实证据，供收票汇报直接引用（断言之外的实测值）。 */
function note(section, detail) {
  const label = String(section).replace(/[[\]]/g, '')
  console.log(`[证据][${label}] ${detail}`)
}

function walkTree(root) {
  const stats = { paths: [], fileCount: 0, totalBytes: 0, runs: 0 }
  async function visit(dir, rel) {
    let entries
    try {
      entries = await readFileDir(dir)
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      const relPath = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (rel === 'runs' && /^\d{8}-\d{4}(?:-\d+)?$/.test(entry.name)) stats.runs += 1
        await visit(full, relPath)
        continue
      }
      const info = await stat(full).catch(() => null)
      if (!info || !info.isFile()) continue
      stats.paths.push(relPath)
      stats.fileCount += 1
      stats.totalBytes += info.size
    }
  }
  return visit(root, '').then(() => {
    stats.paths.sort()
    return stats
  })
}

async function readFileDir(dir) {
  return readdir(dir, { withFileTypes: true })
}

/** 从真号池里取启用站点；只读解析原始 store.json，不调用会改写损坏文件的 readStore。 */
async function readRealPool() {
  const deps = await loadDispatchDeps()
  const file = typeof deps.storePath === 'function' ? deps.storePath() : null
  if (typeof file !== 'string' || file === '') return { deps, store: null, error: deps.error || 'storePath 不可用' }
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { deps, store: null, error: 'store.json 尚未创建' }
    return { deps, store: null, error: error?.message || String(error) }
  }
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
    return { deps, store: parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null, error: null }
  } catch (error) {
    return { deps, store: null, error: `store.json 不是合法 JSON：${error?.message || error}` }
  }
}

function enabledStations(store) {
  return (Array.isArray(store?.pool) ? store.pool : []).filter((station) => station && station.enabled !== false)
}

function makeTask(id, route, extra = {}) {
  return {
    id,
    goal: `完成 ${id} 的目标`,
    context: `${id} 的背景与约束`,
    route: { provider: route.provider, model: route.model },
    tools: 'read',
    acceptance: `${id} 的产物可复核`,
    output_format: 'markdown',
    ...extra,
  }
}

function readRecordArgs(taskId, route, extra = {}) {
  return {
    task_id: taskId,
    request: { provider: route.provider, model: route.model, prompt: `执行 ${taskId}` },
    reply: `${taskId} 完成：产物已写入临时目录，附证据行。`,
    usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
    elapsed_ms: 1234,
    finish_reason: 'stop',
    tools_used: ['read'],
    tools_missing: ['web_fetch'],
    acceptance: `通过：${taskId} 的产物与验收标准逐条对上。`,
    ...extra,
  }
}

/* ------------------------------------------------------------------ */
/* [1/7] 真实装配                                                      */
/* ------------------------------------------------------------------ */

test('[1/7] 真实装配：apply(ctx) 注册四个 center_* 工具，名字/描述/schema 齐全', async () => {
  const live = assembleLive()

  assert.equal(pluginName, 'dsh-dispatch-center')
  assert.equal(live.disposers.length, 4, 'apply 应该通过 ctx.effect 注册四个工具')
  assert.equal(live.registrations.length, 4)
  assert.deepEqual(
    live.registrations.map(({ tool }) => tool.name).sort(),
    ['center_prepare', 'center_record', 'center_status', 'center_validate'],
  )

  const expectedRequired = {
    center_prepare: ['goal'],
    center_validate: ['plan'],
    center_record: [
      'task_id',
      'request',
      'reply',
      'usage',
      'elapsed_ms',
      'finish_reason',
      'tools_used',
      'tools_missing',
      'acceptance',
    ],
    center_status: [],
  }

  for (const { tool, label } of live.registrations) {
    assert.equal(label, `调度中心 · ${tool.name}`)
    chinese(tool.description, `${tool.name}.description`)
    assert.ok(String(tool.description).length >= 20, `${tool.name} 的描述应该足以让模型判断用途`)
    assert.equal(tool.parameters?.type, 'object')
    assert.deepEqual(tool.parameters.required, expectedRequired[tool.name], `${tool.name} 必填字段`)
    for (const field of tool.parameters.required) {
      assert.ok(tool.parameters.properties?.[field], `${tool.name}.${field} 必须在 properties 里声明`)
    }
    assert.equal(tool.parameters.additionalProperties, false)
    assert.equal(typeof tool.execute, 'function')
    assert.equal(typeof tool.output?.render, 'function')
    assert.ok(Array.isArray(tool.output?.schema?.required) && tool.output.schema.required.length > 0)
    assert.equal(typeof tool.isConcurrencySafe, 'function')
    assert.equal(typeof tool.isConcurrencySafe(), 'boolean')
  }

  note(
    '[1/7]',
    `apply(ctx) 真实注册 ${live.registrations.length} 个：` +
      live.registrations
        .map(({ tool, label }) => `${tool.name}「${label}」，必填 ${tool.parameters.required.join('/') || '无'}，描述 ${String(tool.description).length} 字`)
        .join('；'),
  )

  // 中心工具的并发安全声明体现分工：建账/校验/记账写账本，对账只读。
  assert.equal(live.tools.center_prepare.tool.isConcurrencySafe(), false)
  assert.equal(live.tools.center_validate.tool.isConcurrencySafe(), false)
  assert.equal(live.tools.center_record.tool.isConcurrencySafe(), false)
  assert.equal(live.tools.center_status.tool.isConcurrencySafe(), true)

  // 注册生命周期真的交回 effect：dispose 之后注册表为空。
  disposeLive(live)
  assert.equal(live.registrations.length, 0, 'ctx.effect 的 dispose 应能撤销注册')

  // early 加载阶段 tools 服务未就绪：只记日志，不注册、不炸。
  const bare = createLiveCtx()
  delete bare.ctx.tools
  apply(bare.ctx)
  assert.equal(bare.registrations.length, 0)
  assert.ok(bare.logs.some((line) => /tools unavailable/.test(line)), 'tools 未就绪时应打一条降级日志')
})

/* ------------------------------------------------------------------ */
/* [2/7] 能力清单真生成                                                */
/* ------------------------------------------------------------------ */

test('[2/7] 能力清单真生成：真号池 → 站点/模型/星级/速度/限流/陈旧 字段齐全，且只读', async () => {
  const { deps, store, error } = await readRealPool()
  const root = await tempRoot('cap-real')
  process.env[ENV_NAME] = root
  const live = assembleLive()
  const prepare = live.tools.center_prepare.tool

  const storeFile = typeof deps.storePath === 'function' ? deps.storePath() : null
  const before = storeFile && existsSync(storeFile) ? await stat(storeFile) : null

  try {
    if (!store || enabledStations(store).length === 0) {
      // 数据缺失/号池为空：按降级路径走，且降级说明必须存在。
      const result = await prepare.execute({ goal: '验收降级：无号池', workspace: root }, {})
      const markdown = await readFile(result.capability, 'utf8')
      assert.ok(result.warnings.length > 0, `号池不可用时应给出告警（当前：${error || '号池为空'}）`)
      assert.match(markdown, /路由数据不可用|号池为空/)
      assert.match(markdown, /## 调度约束/)
      return
    }

    const stations = enabledStations(store)
    const sessionStation = stations[0]
    const sessionKey = stationKey(sessionStation.provider, sessionStation.model)
    const otherStation = stations.find((s) => stationKey(s.provider, s.model) !== sessionKey)

    const result = await prepare.execute(
      { goal: '把三份文档整理成一份汇总', constraints: '只读；不要改仓库', workspace: root },
      { agent: { model: { current: () => ({ provider: sessionStation.provider, model: sessionStation.model }) } } },
    )

    assert.ok(existsSync(result.commander), '总指挥.md 应落盘')
    assert.ok(existsSync(result.capability), '能力清单.md 应落盘')
    const commander = await readFile(result.commander, 'utf8')
    assert.match(commander, /## 目标[\s\S]*把三份文档整理成一份汇总/)
    assert.match(commander, /## 约束[\s\S]*只读；不要改仓库/)
    assert.match(commander, /## 固定系统提示/)

    const markdown = await readFile(result.capability, 'utf8')
    assert.match(markdown, /# 能力清单/)
    assert.match(markdown, /## 可用路由/)
    assert.match(markdown, /\| 站点 \| 星级 \| 速度 \| 备注 \|/)

    assert.equal(result.routes, stations.length, '可用路由数应等于启用站点数（被剔除的本会话模型单列）')
    assert.ok(result.routes > 0)
    assert.ok(otherStation, '真实号池至少要有两个站点')

    // 站点 + 模型：表里出现 provider/model 键与星级、速度原值；本会话模型只出现在剔除说明里。
    assert.ok(markdown.includes(`本会话模型不参与派发：${sessionKey}`), '本会话模型应被明确剔除')
    assert.ok(markdown.includes(stationKey(otherStation.provider, otherStation.model)))
    assert.match(markdown, /\| .+\/.+ \| (未评级|\d+ 星) \| /)
    assert.match(markdown, /原值 \d+ ms · 采样 \d{4}-\d{2}-\d{2}T/)
    assert.match(markdown, /(新鲜|陈旧（超过 24 小时）|采样时间未知)/)

    // 陈旧速度：结果里的数字 = 按 24h 口径独立重算的数字；有陈旧样本时清单里要写「陈旧」。
    const speed = store.speed ?? {}
    const staleExpected = stations.filter((station) => {
      const entry = speed[stationKey(station.provider, station.model)]
      const at = entry?.at ? Date.parse(entry.at) : Number.NaN
      return Number.isFinite(at) && Date.now() - at > SPEED_STALE_MS
    }).length
    assert.equal(result.stale, staleExpected)
    if (staleExpected > 0) assert.match(markdown, /陈旧（超过 24 小时）/)

    // 限流：号池持久化值（2/30/60000/900000）必须如实写进调度约束。
    const throttle = store.throttle ?? {}
    assert.match(markdown, new RegExp(`中心自身并发上限：${CENTER_CONCURRENCY}`))
    assert.match(markdown, new RegExp(`站点限流并发：${throttle.concurrency}`))
    assert.match(markdown, new RegExp(`每分钟请求数：${throttle.rpm}`))
    assert.match(markdown, /429 冷却时长：\d+ ms（上限 \d+ ms）/)
    assert.match(markdown, /插件自有路由不计入号池限流/)

    // 工具分组来自权限查询 full 预设的现场解析。
    assert.match(markdown, /## 可见工具分组（权限查询 full 预设的实际解析）/)
    assert.match(markdown, /### read 组/)
    assert.match(markdown, /### write 组/)
    assert.ok(result.toolGroups.length > 0)
    assert.deepEqual(result.excluded, [sessionKey])
    assert.equal(result.sessionModel.provider, sessionStation.provider)
    note(
      '[2/7]',
      `真号池：启用站点 ${stations.length}，可用路由 ${result.routes}，陈旧速度 ${result.stale}，` +
        `工具分组 ${result.toolGroups.join('/')}，剔除 ${JSON.stringify(result.excluded)}，` +
        `限流 ${throttle.concurrency} 并发 / ${throttle.rpm} rpm / ${throttle.cooldownMs ?? 60000}ms 冷却（上限 ${throttle.maxCooldownMs ?? 900000}ms）`,
    )

    // 工具刚生成的只是快照，号池是只读访问：文件大小与修改时间都不该变。
    if (before) {
      const afterStat = await stat(storeFile)
      assert.equal(afterStat.size, before.size, '能力清单生成不应改写号池数据文件')
      assert.equal(afterStat.mtimeMs, before.mtimeMs, '能力清单生成不应触碰号池数据的 mtime')
    }
  } finally {
    disposeLive(live)
  }

  // 无条件覆盖降级路径：注入一个不可用的依赖源，断言说明文字存在。
  const degradeRoot = await tempRoot('cap-degrade')
  process.env[ENV_NAME] = degradeRoot
  const degradeTool = createCenterPrepareTool({}, {}, async () => ({
    readStore: undefined,
    resolveDispatchTools: undefined,
    error: '模拟：号池数据模块不可用',
    warnings: ['调度插件号池数据模块不可用：模拟'],
  }))
  const degraded = await degradeTool.execute({ goal: '验降级', workspace: degradeRoot }, {})
  const degradedMarkdown = await readFile(degraded.capability, 'utf8')
  assert.ok(degraded.warnings.some((warning) => /号池数据读取失败/.test(warning)))
  assert.match(degradedMarkdown, /路由数据不可用，无法列出可派发站点。/)
  assert.match(degradedMarkdown, /速度\/星级数据不可用：模拟：号池数据模块不可用/)
  assert.match(degradedMarkdown, /未能解析可见工具：模拟：号池数据模块不可用/)
  note('[2/7] 降级', `readStore 不可用 → 告警 ${JSON.stringify(degraded.warnings)}，清单写明「路由数据不可用」`)
})

/* ------------------------------------------------------------------ */
/* [3/7] 四类不合格派发单被拒                                          */
/* ------------------------------------------------------------------ */

test('[3/7] 四类不合格派发单被 center_validate 拒绝并指名原因', async () => {
  const { store } = await readRealPool()
  const stations = enabledStations(store)
  assert.ok(stations.length >= 2, '需要真实号池里的至少两个启用站点来构造合格任务')
  const [routeA, routeB] = stations

  const root = await tempRoot('validate')
  process.env[ENV_NAME] = root
  const live = assembleLive()
  const validate = live.tools.center_validate.tool

  try {
    // 1) 缺任务
    const empty = await validate.execute({ plan: { goal: '空派发单', tasks: [] } }, {})
    assert.equal(empty.ok, false)
    assert.deepEqual(empty.reasons.map((reason) => reason.code), ['tasks-empty'])
    assert.match(empty.reasons[0].message, /至少要有一个任务/)
    assert.equal(empty.next, 'rewrite')
    assert.equal(empty.round, 1)

    // 2) 依赖成环
    const cyclic = await validate.execute(
      {
        plan: {
          goal: '成环',
          tasks: [makeTask('T1', routeA, { depends_on: ['T2'] }), makeTask('T2', routeB, { depends_on: ['T1'] })],
        },
      },
      {},
    )
    assert.equal(cyclic.ok, false)
    const cycleReason = cyclic.reasons.find((reason) => reason.code === 'dependency-cycle')
    assert.ok(cycleReason, `应报依赖成环，实际：${JSON.stringify(cyclic.reasons)}`)
    assert.deepEqual([...new Set(cycleReason.cycle)].sort(), ['T1', 'T2'])
    assert.equal(cycleReason.cycle[0], cycleReason.cycle[cycleReason.cycle.length - 1], '环应闭合回到起点')
    assert.match(cycleReason.message, /依赖成环：T1 → T2 → T1/)
    assert.equal(cyclic.next, 'ask-user', '同一轮第二次不合格应改交用户拍板')

    // 3) 并发超上限
    const over = await validate.execute(
      { plan: { goal: '并发 3', concurrency: 3, tasks: [makeTask('T1', routeA), makeTask('T2', routeB)] } },
      {},
    )
    assert.equal(over.ok, false)
    const concurrencyReason = over.reasons.find((reason) => reason.code === 'concurrency-exceeded')
    assert.ok(concurrencyReason, `应报并发超上限，实际：${JSON.stringify(over.reasons)}`)
    assert.match(concurrencyReason.message, /中心并发上限是 2/)

    // 4) 模型不可见（路由不在本会话可用候选里）
    const ghost = await validate.execute(
      { plan: { goal: '派给不存在的模型', tasks: [makeTask('T1', { provider: 'ghost-provider', model: 'ghost-model' })] } },
      {},
    )
    assert.equal(ghost.ok, false)
    const routeReason = ghost.reasons.find((reason) => reason.code === 'route-not-available')
    assert.ok(routeReason, `应报路由不可用，实际：${JSON.stringify(ghost.reasons)}`)
    assert.equal(routeReason.task, 'T1')
    assert.match(routeReason.message, /ghost-provider\/ghost-model 不在可用候选里/)

    note(
      '[3/7]',
      '四张不合格单：' +
        JSON.stringify([
          { 缺任务: empty.reasons.map((r) => `${r.code}:${r.message}`) },
          { 成环: [cycleReason.message, `cycle=${cycleReason.cycle.join('→')}`, `next=${cyclic.next},round=${cyclic.round}`] },
          { 并发: concurrencyReason.message },
          { 模型不可见: routeReason.message },
        ]),
    )

    // 四张单都不合格 → 一张都不许落盘成基准。
    assert.equal(existsSync(join(root, FILE_PLAN)), false, '顶层 派发单.md 不应被不合格单写入')
    assert.equal(existsSync(join(ghost.runDir, FILE_PLAN)), false, '本轮 派发单.md 不应被不合格单写入')
    assert.ok(existsSync(join(ghost.runDir, '校验状态.json')), '不合格轮次应留下校验状态供重写/拍板')
  } finally {
    disposeLive(live)
  }
})

/* ------------------------------------------------------------------ */
/* [4/7] 账本真落盘 + 对账无缺口                                       */
/* ------------------------------------------------------------------ */

test('[4/7] 账本真落盘与对账：派发单→记录→_plan.md→complete；删记录后缺口现形', async () => {
  const { store } = await readRealPool()
  const stations = enabledStations(store)
  assert.ok(stations.length >= 2)
  const [routeA, routeB] = stations

  const root = await tempRoot('ledger')
  process.env[ENV_NAME] = root
  const live = assembleLive()
  const validate = live.tools.center_validate.tool
  const record = live.tools.center_record.tool
  const status = live.tools.center_status.tool

  try {
    const accepted = await validate.execute(
      {
        plan: {
          goal: '验收整轮账本',
          tasks: [makeTask('T1', routeA), makeTask('T2', routeB, { depends_on: ['T1'] })],
        },
      },
      {},
    )
    assert.equal(accepted.ok, true, JSON.stringify(accepted.reasons ?? []))
    assert.equal(accepted.tasks, 2)
    assert.ok(existsSync(accepted.plan.path), '本轮 派发单.md 应落盘')
    assert.ok(existsSync(accepted.plan.topPath), '顶层 派发单.md 应留档')
    const planText = await readFile(accepted.plan.path, 'utf8')
    assert.match(planText, /# 派发单/)
    assert.match(planText, /## 派发单原文（JSON）/)
    assert.match(planText, /"T1"/)

    const t1 = await record.execute(readRecordArgs('T1', routeA), {})
    assert.equal(t1.ok, true)
    assert.equal(t1.verdict, 'pass')
    assert.equal(t1.tasksRecorded, 1)
    assert.ok(existsSync(t1.record))
    const recordText = await readFile(t1.record, 'utf8')
    assert.match(recordText, /# T1 — 任务记录/)
    assert.match(recordText, /## 派发单原文（该任务）/)
    assert.match(recordText, /## 请求参数/)
    assert.match(recordText, /## 完整回复/)
    assert.match(recordText, /## 验收结论/)
    assert.match(recordText, /\*\*判定：通过\*\*/)
    assert.match(recordText, /## 工具使用/)
    assert.match(recordText, /（模型做了）/)
    assert.match(recordText, /（工具没给到）/)
    assert.match(recordText, /## 用量与耗时/)
    assert.match(recordText, /elapsed_ms）：1234 ms/)
    assert.match(recordText, /finish_reason）：stop/)

    const t2 = await record.execute(readRecordArgs('T2', routeB, { final: true }), {})
    assert.equal(t2.ok, true)
    assert.equal(t2.tasksRecorded, 2)
    assert.equal(t2.tasksTotal, 2)
    assert.ok(existsSync(t2.planSummary), '_plan.md 应落盘')
    const summary = await readFile(t2.planSummary, 'utf8')
    assert.match(summary, /# 本轮派发单与总体结论/)
    assert.match(summary, /## 派发单摘要/)
    assert.match(summary, /## 总体结论/)
    assert.match(summary, /总体结论：通过（已记录 2\/2 个任务；通过 2 个，未通过 0 个）/)
    assert.match(summary, /- T1：通过/)
    assert.match(summary, /- T2：通过/)

    const beforeStatus = await walkTree(root)
    const report = await status.execute({}, {})
    assert.equal(report.ok, true)
    assert.equal(report.readonly, true)
    assert.equal(report.baseline, 'run-plan')
    assert.equal(report.progress.total, 2)
    assert.equal(report.progress.recorded, 2)
    assert.equal(report.progress.accepted, 2)
    assert.equal(report.progress.gapCount, 0)
    assert.equal(report.progress.complete, true)
    assert.deepEqual(report.gaps.dispatchedNotRecorded, [])
    assert.deepEqual(report.gaps.recordedNotAccepted, [])
    assert.deepEqual(report.gaps.neverDispatched, [])
    assert.equal(report.gaps.neverDispatchedAvailable, false)
    assert.equal(report.ledger.fileCount, beforeStatus.fileCount, '对账报的文件数应等于磁盘实际文件数')
    assert.equal(report.ledger.totalBytes, beforeStatus.totalBytes, '对账报的字节数应等于磁盘实际总字节')
    // final 收口会清掉 runs/.current-run.json，所以落盘是 6 个：
    // 顶层 派发单.md + runs/<轮>/（派发单.md、校验状态.json、T1-记录.md、T2-记录.md、_plan.md）。
    assert.ok(report.ledger.fileCount >= 6, `应至少落 6 个文件，实际 ${report.ledger.fileCount}`)
    assert.equal(existsSync(join(root, 'runs', '.current-run.json')), false, 'final 收口后本轮指针应被清掉')
    assert.equal(report.ledger.runs, 1)
    note(
      '[4/7]',
      `对账 complete=${report.progress.complete}，baseline=${report.baseline}，` +
        `recorded=${report.progress.recorded}/${report.progress.total}，accepted=${report.progress.accepted}，` +
        `缺口 ${JSON.stringify(report.gaps)}，账本 ${report.ledger.fileCount} 文件 ${report.ledger.totalBytes} 字节，` +
        `目录 ${report.runDir}`,
    )

    const statusText = status.output.render({}, report)[0].text
    assert.match(statusText, /调度中心对账：共 2 个任务，全部完成（有记录且有验收结论），无缺口。/)
    assert.match(statusText, new RegExp(`- 账本：${report.ledger.fileCount} 个文件，共 ${report.ledger.totalBytes} 字节`))

    // center_status 只读：前后文件清单/字节完全一致。
    const afterStatus = await walkTree(root)
    assert.deepEqual(afterStatus.paths, beforeStatus.paths)
    assert.equal(afterStatus.totalBytes, beforeStatus.totalBytes)

    // 手工删一条记录：对账必须把缺口报出来，而不是仍然 complete。
    await rm(t2.record)
    assert.equal(existsSync(t2.record), false)
    const gap = await status.execute({}, {})
    assert.equal(gap.progress.complete, false)
    assert.equal(gap.progress.recorded, 1)
    assert.equal(gap.progress.accepted, 1)
    assert.equal(gap.progress.gapCount, 1)
    assert.equal(gap.gaps.dispatchedNotRecorded.length, 1)
    assert.equal(gap.gaps.dispatchedNotRecorded[0].taskId, 'T2')
    assert.equal(gap.gaps.dispatchedNotRecorded[0].goal, '完成 T2 的目标')
    const gapText = status.output.render({}, gap)[0].text
    assert.match(gapText, /有缺口 1 个/)
    assert.match(gapText, /派了但没记录：/)
    assert.match(gapText, /- T2：完成 T2 的目标/)
    note(
      '[4/7] 删记录后',
      `complete=${gap.progress.complete}，recorded=${gap.progress.recorded}，gapCount=${gap.progress.gapCount}，` +
        `dispatchedNotRecorded=${JSON.stringify(gap.gaps.dispatchedNotRecorded.map((item) => item.taskId))}`,
    )
  } finally {
    disposeLive(live)
  }
})

/* ------------------------------------------------------------------ */
/* [5/7] 并发与限流                                                    */
/* ------------------------------------------------------------------ */

test('[5/7] 并发与限流：排队、拒绝、429 冷却窗口的行为与规格一致（不真打模型）', async () => {
  assert.equal(CENTER_CONCURRENCY, 2, '中心并发上限固定为 2')
  assert.deepEqual(
    { ...THROTTLE_DEFAULTS },
    { concurrency: 1, rpm: 30, cooldownMs: 60_000, maxCooldownMs: 900_000 },
    '底层限流工厂默认：并发 1、每分钟 30 次、429 冷却 60s（上限 900s）；号池持久化默认并发 2',
  )

  // 同一站点限 1：第二个、第三个真实排队；不同站点互不阻塞。
  const throttle = createThrottle({ concurrency: 1, rpm: 1000, cooldownMs: 1000, maxCooldownMs: 2000 })
  const finished = []
  try {
    const releaseFirst = await throttle.acquire('station-a')
    assert.equal(throttle.view('station-a').inflight, 1)

    const second = throttle.acquire('station-a').then((release) => {
      finished.push('second')
      return release
    })
    const third = throttle.acquire('station-a').then((release) => {
      finished.push('third')
      return release
    })
    await Promise.resolve()
    assert.equal(throttle.view('station-a').waiting, 2, '同一站点并发 1 时后两个应排队')
    assert.equal(throttle.view('station-a').inflight, 1)

    const releaseOther = await throttle.acquire('station-b')
    assert.equal(throttle.view('station-b').inflight, 1, '不同站点各算各的并发')

    releaseFirst()
    const releaseSecond = await second
    assert.deepEqual(finished, ['second'], '排队按 FIFO 放行')
    assert.equal(throttle.view('station-a').inflight, 1)
    assert.equal(throttle.view('station-a').waiting, 1)

    releaseSecond()
    const releaseThird = await third
    assert.deepEqual(finished, ['second', 'third'])
    releaseThird()
    releaseOther()
    assert.equal(throttle.view('station-a').inflight, 0)
    assert.equal(throttle.view('station-a').waiting, 0)
    note('[5/7] 排队', `同站点并发 1：waiting 峰值 2，FIFO 放行顺序 ${JSON.stringify(finished)}；异站点独立放行`)
  } finally {
    throttle.dispose()
  }

  // 每分钟 30 次（这里用 2 次窗口）耗尽后：不拒绝，而是等窗口，绝不超发。
  const rpmThrottle = createThrottle({ concurrency: 2, rpm: 2, windowMs: 60_000 })
  try {
    const a = await rpmThrottle.acquire('p')
    const b = await rpmThrottle.acquire('p')
    const waiting = rpmThrottle.acquire('p')
    await Promise.resolve()
    assert.equal(rpmThrottle.view('p').waiting, 1)
    assert.equal(rpmThrottle.view('p').rpmUsed, 2)
    a()
    await Promise.resolve()
    assert.equal(rpmThrottle.view('p').waiting, 1, '窗口未到，空出并发也不放行第三个')
    note('[5/7] 限流', `rpm=2：用掉 2 次后第三个排队（waiting=1），释放并发也不提前放行；dispose 后拒绝排队者`)
    rpmThrottle.dispose()
    await assert.rejects(waiting, /Throttle disposed/, '收尾 dispose 应拒绝仍在排队的请求')
    b()
  } finally {
    rpmThrottle.dispose()
  }

  // 429：冷却窗口内再进一个，直接拒绝（不是排队），并给出剩余毫秒；窗口封顶。
  const cooling = createThrottle({ concurrency: 1, cooldownMs: 50, maxCooldownMs: 120, rpm: 1000 })
  try {
    cooling.report('p', { rateLimited: true })
    const window = cooling.view('p')
    assert.equal(window.consecutiveFailures, 1)
    const remaining = window.coolingUntil - Date.now()
    assert.ok(remaining > 0 && remaining <= 50, `首次 429 冷却应在 (0,50]ms，实际 ${remaining}`)

    await assert.rejects(cooling.acquire('p'), (error) => {
      assert.ok(error instanceof ThrottleCoolingError)
      assert.equal(error.code, 'THROTTLE_COOLING')
      assert.ok(error.retryAfterMs > 0 && error.retryAfterMs <= 50)
      assert.match(error.message, /cooling down/)
      return true
    })

    // 服务端给的 retryAfter 很长时按 maxCooldownMs 封顶，不许无限期拒绝。
    cooling.report('p', { rateLimited: true, retryAfterMs: 10_000_000 })
    const capped = cooling.view('p').coolingUntil - Date.now()
    assert.ok(capped > 0 && capped <= 120, `冷却必须封顶 maxCooldownMs(120)，实际 ${capped}`)

    await new Promise((resolveSleep) => setTimeout(resolveSleep, 140))
    const release = await cooling.acquire('p')
    release()
    assert.equal(cooling.view('p').coolingUntil, 0, '窗口过后应恢复可派发')
    note('[5/7] 429', `首次冷却 ${remaining}ms 内 acquire 立即拒绝（THROTTLE_COOLING），retryAfter 10,000,000ms 被压到 ${capped}ms，窗口后恢复`)
  } finally {
    cooling.dispose()
  }
})

/* ------------------------------------------------------------------ */
/* [6/7] 预设可选中（profile 链路，只读）                              */
/* ------------------------------------------------------------------ */

test('[6/7] 预设可选中：单个 link 包同时挂 dispatch 与调度中心，patch 里 dispatcher 元数据齐全（链路灯就绪）', async (t) => {
  const profileDir = join(homedir(), '.dsh', 'profiles', 'desktop')
  if (!existsSync(profileDir)) {
    t.skip(`本机没有 ${profileDir}，无法只读检查 profile 链路`)
    return
  }

  const profilePkg = JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8'))
  const dependency = profilePkg.dependencies?.['dsh-dispatch-center']
  assert.ok(typeof dependency === 'string' && dependency.startsWith('link:'), 'profile 应通过 link: 依赖合并后的包')
  const linkTarget = dependency.slice('link:'.length)
  assert.ok(isAbsolute(linkTarget), `link 目标应是绝对路径，实际 ${linkTarget}`)
  const linkedReal = await realpath(resolve(linkTarget))
  const pluginReal = await realpath(PLUGIN_DIR)
  assert.equal(linkedReal, pluginReal, 'link: 目标必须解析到合并后的插件包根')

  const installedPath = join(profileDir, 'node_modules', 'dsh-dispatch-center')
  assert.equal(await realpath(installedPath), pluginReal, 'profile 的 node_modules 链接应指向合并后的包根')
  assert.equal(
    profilePkg.dependencies?.['@local/dsh-dispatch'],
    undefined,
    '迁移后不应再依赖旧的 @local/dsh-dispatch',
  )

  assert.ok(
    Array.isArray(profilePkg.dsh?.profile?.bundles) &&
      profilePkg.dsh.profile.bundles.includes('dsh-dispatch-center'),
    'dsh.profile.bundles 必须包含合并后的包，两条 loader 行才会被加载',
  )
  assert.ok(
    !profilePkg.dsh.profile.bundles.includes('@local/dsh-dispatch'),
    '迁移后不应再保留旧的 @local/dsh-dispatch bundle',
  )

  // 合并后的 bundle patch：Host 层 dispatch 行 + preset dispatcher 元数据都在同一份里。
  const ownPkg = JSON.parse(await readFile(join(PLUGIN_DIR, 'package.json'), 'utf8'))
  assert.equal(ownPkg.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.equal(ownPkg.exports?.['./center'], './center/index.js', 'package.json 必须导出 center 子路径')
  assert.ok(existsSync(join(PLUGIN_DIR, 'center', 'index.js')), 'center/index.js 必须存在')
  const patchPath = join(PLUGIN_DIR, ownPkg.dsh.bundle.patch)
  assert.ok(existsSync(patchPath), 'cordis.patch.yml 必须真实存在')
  const patch = await readFile(patchPath, 'utf8')

  assert.match(patch, /- id:\s*dispatch\s*\n\s*name:\s*'dsh-dispatch-center'/, 'Host 层 dispatch 行必须存在')
  assert.match(patch, /id:\s*preset-dispatcher/)
  assert.match(patch, /^\s*id:\s*dispatcher\s*$/m)
  assert.match(patch, /name:\s*调度中心/)
  const descriptionMatch = patch.match(/description:\s*(\S.*)$/m)
  assert.ok(descriptionMatch, 'preset dispatcher 必须有 description')
  chinese(descriptionMatch[1], 'dispatcher 的 description')
  assert.ok(descriptionMatch[1].trim().length > 10)
  assert.match(patch, /order:\s*5/)
  assert.match(patch, /id:\s*dispatch-center-runtime/)
  assert.match(patch, /name:\s*'dsh-dispatch-center\/center'/, '预设运行时行必须指向同包 center 子路径')
  assert.doesNotMatch(patch, /@local\/dsh-dispatch/, '迁移后的 patch 不应再引用旧的 @local 包名')
  assert.match(patch, /- id:\s*persona/)
  assert.match(patch, /name:\s*'@deepseek-ai\/dsh-persona'/)
  note(
    '[6/7]',
    `profile=${profileDir}；dependencies["dsh-dispatch-center"]=${dependency}；` +
      `realpath(link)==realpath(包根)==realpath(node_modules 链接)；bundles=${JSON.stringify(profilePkg.dsh.profile.bundles)}；` +
      `preset id=dispatcher name=调度中心 description=${descriptionMatch[1].trim().slice(0, 24)}… order=5；runtime='dsh-dispatch-center/center'`,
  )

  // 链路灯就绪 ≠ 真会话里已出现：后者需要用户在 GUI 新开会话，脚本不冒充已验证。
  if (typeof t.diagnostic === 'function') {
    t.diagnostic('链路灯就绪（单包 link + bundles + 合并 patch 元数据）；真会话里是否出现见末尾「需人工 1/3」。')
  }
})

/* ------------------------------------------------------------------ */
/* [7/7] 收尾问句与 center_status 数字字段                             */
/* ------------------------------------------------------------------ */

test('[7/7] 收尾话术要求的「体积与文件数」与 center_status 的数字字段对得上', async () => {
  const { store } = await readRealPool()
  const stations = enabledStations(store)
  assert.ok(stations.length >= 1)

  const root = await tempRoot('closing')
  process.env[ENV_NAME] = root
  const live = assembleLive()
  try {
    const validate = live.tools.center_validate.tool
    const record = live.tools.center_record.tool
    const status = live.tools.center_status.tool

    const accepted = await validate.execute(
      { plan: { goal: '收尾数字对齐', tasks: [makeTask('T1', stations[0])] } },
      {},
    )
    assert.equal(accepted.ok, true, JSON.stringify(accepted.reasons ?? []))
    await record.execute(readRecordArgs('T1', stations[0], { final: true }), {})

    const report = await status.execute({}, {})
    assert.equal(report.ok, true)
    assert.equal(report.progress.complete, true)
    assert.equal(report.ledger.fileCount, (await walkTree(root)).fileCount)
    assert.equal(report.ledger.totalBytes, (await walkTree(root)).totalBytes)
    assert.equal(typeof report.ledger.fileCount, 'number')
    assert.equal(typeof report.ledger.totalBytes, 'number')

    // 收尾话术原文：问一次是否删除、默认保留、选择保留就报体积与文件数（取 center_status 的数字）。
    const patch = await readFile(join(PLUGIN_DIR, 'cordis.patch.yml'), 'utf8')
    const closing = patch.split('# 收尾')[1] ?? ''
    assert.ok(closing.length > 0, '预设提示里应有 # 收尾 段')
    assert.match(closing, /问一次是否删除账本目录/)
    assert.match(closing, /默认保留，不要主动删/)
    assert.match(closing, /体积与文件数/)
    assert.match(closing, /取 center_status 的数字/)
    assert.doesNotMatch(closing, /自动删除|默认删除/)

    // 话术里的两个数字就是 center_status 的 ledger.fileCount / ledger.totalBytes：
    // 渲染行「账本：N 个文件，共 M 字节」必须与结果字段、磁盘实际值三者一致。
    const rendered = status.output.render({}, report)[0].text
    const numbers = rendered.match(/- 账本：(\d+) 个文件，共 (\d+) 字节/)
    assert.ok(numbers, `对账渲染应包含「账本：N 个文件，共 M 字节」，实际：${rendered}`)
    assert.equal(Number(numbers[1]), report.ledger.fileCount)
    assert.equal(Number(numbers[2]), report.ledger.totalBytes)

    const tree = await walkTree(root)
    assert.equal(report.ledger.fileCount, tree.fileCount)
    assert.equal(report.ledger.totalBytes, tree.totalBytes)

    // schema 也把这两个字段暴露给模型，话术里的名字不是孤证。
    const ledgerSchema = status.output.schema.properties.ledger.properties
    assert.ok(ledgerSchema.fileCount && ledgerSchema.totalBytes, 'center_status 的 schema 应声明 fileCount/totalBytes')
    note(
      '[7/7]',
      `收尾话术「体积与文件数 → 取 center_status 的数字」对上：ledger.fileCount=${report.ledger.fileCount}，` +
        `ledger.totalBytes=${report.ledger.totalBytes}，渲染行「- 账本：${numbers[1]} 个文件，共 ${numbers[2]} 字节」`,
    )
  } finally {
    disposeLive(live)
  }
})

/* ------------------------------------------------------------------ */
/* 需人工：脚本明确不冒充验证的几件事                                  */
/* ------------------------------------------------------------------ */

test('[需人工 1/3] 新会话选「调度中心」后，模型应能列出四个 center_* 工具', { skip: '需要用户手动在 GUI 新开会话（脚本不许重启宿主）' }, () => {})

test('[需人工 2/3] 真实模型派发遇到 429 时，冷却窗口内的下一次派发被拒、窗口后恢复', { skip: '真打模型 API 才能制造 429（脚本只验证队列/限流代码）' }, () => {})

test('[需人工 3/3] 宿主 reload / 插件管理器重装同一条目后，插件 active 且四个工具可见', { skip: '需要重启宿主或重装插件（脚本不许操作宿主）' }, () => {})

test('[人工验收清单] 打印三步验证据（只打印，不判定）', (t) => {
  const lines = [
    '',
    '===== 票 07 人工验收清单（脚本只验到「链路灯就绪」） =====',
    '1. 新会话选预设「调度中心」→ 发一句「列出你可用的 center_ 工具」。',
    '   期望：看到 center_prepare / center_validate / center_record / center_status 四个，',
    '   描述前缀是「调度中心 · 」，不是别人的工具。',
    '2. 真实模型派发：串行派两个任务（或等真实 429）→ 看派发结果里的 429 冷却行为。',
    '   期望：冷却窗口内下一次派发立即被拒（错误含 THROTTLE_COOLING / retryAfterMs），',
    '   窗口过后恢复；真实失败也调用 center_record 落账（finish_reason 如实写）。',
    '3. 宿主 reload / 插件管理器禁用再启用（或重装同一条目）→ 等新会话可见。',
    '   期望：插件行 active，新会话里四个 center_* 仍在；不需要改仓库文件。',
    '说明：以上三条脚本刻意不自动做——重启宿主、真打 API、GUI 新会话都超出本票写入边界。',
    '============================================================',
  ]
  console.log(lines.join('\n'))
})
