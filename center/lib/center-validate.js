import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { normalizePool } from '../../pool.js'
import { CENTER_CONCURRENCY, collectCapability, stationKey } from './capability.js'
import { safeTaskId } from './center-record.js'
import { loadDispatchDeps } from './dispatch-deps.js'
import { FILE_PLAN, resolveLatchedLedgerRoot, writeAtomic, writeSnapshot, writeWithBackup } from './ledger.js'
import { renderDispatchPlan, validateDispatchPlan } from './plan.js'
import { resolveRunDir } from './run-dir.js'

/**
 * center_validate：校验派发单并落进本轮账本。
 *
 * 这是派发前的最后一道机械闸门，只做三件事：
 * 1）现场重算候选路由与可见工具（复用 center_prepare 的同一套数据源），不信旧快照；
 * 2）按票面规则逐条校验，不合格就给出可直接回灌模型的结构化原因；
 * 3）合格则把派发单写进本轮目录并在账本顶层留一份，作为后续记账/对账的唯一基准。
 *
 * 它不派发、不改账本里的既有记录：唯一的写入是派发单文件与「校验状态.json」。
 */

/** 本轮目录下的校验轮次状态；存在盘上，重启不丢。 */
export const CENTER_VALIDATE_STATE_FILE = '校验状态.json'

const PARAMETERS = {
  type: 'object',
  properties: {
    plan: {
      // 不限定 type：模型可能传对象也可能传 JSON 文本，两种都在 parsePlanInput 里接受。
      // 写成 oneOf: [{ type: 'object' }, { type: 'string' }] 会让部分宿主的工具 schema 校验器拒收。
      description:
        '派发单：严格 JSON 对象或 JSON 文本，形状 { tasks: [{ id, goal, context, route: { provider, model }, tools, acceptance, output_format, depends_on }] }。最多 6 个任务。',
    },
    workspace: {
      type: 'string',
      description: 'Workspace root when DSH_DISPATCH_CENTER_DIR is unset. An explicit workspace takes effect and is reused by subsequent calls in this process that omit it. With no recorded workspace, defaults to the current working directory.',
    },
  },
  required: ['plan'],
  additionalProperties: false,
}

const REASON_SCHEMA = {
  type: 'object',
  properties: {
    task: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    field: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    code: { type: 'string' },
    message: { type: 'string' },
    cycle: { type: 'array', items: { type: 'string' } },
  },
  required: ['task', 'field', 'code', 'message'],
  additionalProperties: true,
}

const ATTEMPT_SCHEMA = {
  type: 'object',
  properties: {
    round: { type: 'number' },
    at: { type: 'string' },
    reasons: { type: 'array', items: REASON_SCHEMA },
  },
  required: ['round', 'at', 'reasons'],
  additionalProperties: true,
}

const RESULT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    round: { type: 'number' },
    next: { type: 'string' },
    reasons: { type: 'array', items: REASON_SCHEMA },
    rounds: { type: 'array', items: ATTEMPT_SCHEMA },
    runDir: { type: 'string' },
    plan: {
      oneOf: [
        {
          type: 'object',
          properties: { path: { type: 'string' }, topPath: { type: 'string' } },
          additionalProperties: false,
        },
        { type: 'null' },
      ],
    },
    tasks: { type: 'number' },
    peakParallelism: { type: 'number' },
    notes: {
      type: 'array',
      items: {
        type: 'object',
        properties: { task: { oneOf: [{ type: 'string' }, { type: 'null' }] }, message: { type: 'string' } },
        required: ['message'],
        additionalProperties: true,
      },
    },
  },
  required: ['ok', 'round', 'next', 'reasons', 'rounds', 'runDir', 'plan', 'tasks', 'peakParallelism', 'notes'],
  additionalProperties: true,
}

/** 把可用候选路由算出来：启用中的号池站点，去掉本会话模型与重复项。 */
function availableRoutes(store, excluded) {
  const skip = new Set(Array.isArray(excluded) ? excluded : [])
  const routes = []
  for (const station of normalizePool(store?.pool)) {
    if (station.enabled === false) continue
    const key = stationKey(station.provider, station.model)
    if (skip.has(key)) continue
    routes.push({ provider: station.provider, model: station.model, key })
  }
  return routes
}

/** 把 tools 字段现场解析成可判定结果；解析器抛错也要变成结构化原因。 */
function resolveToolSpec({ deps, ctx, exec, allow, spec }) {
  try {
    const resolved = deps.resolveDispatchTools(ctx, exec, spec, { allow })
    const names = Array.isArray(resolved?.names) ? resolved.names : []
    const missing = Array.isArray(resolved?.missing) ? resolved.missing : []
    const requested = Array.isArray(spec) ? spec.map((name) => String(name)) : []
    // 显式工具名里既不进 names 也不进 missing 的，是被调度层静默拦下的禁用工具。
    const skipped = requested.filter((name) => !names.includes(name) && !missing.includes(name))
    return { ok: true, names, missing, skipped }
  } catch (error) {
    const message = String(error?.message || error)
    if (message.includes('unknown tools preset')) return { ok: false, code: 'unknown-preset', message }
    if (message.includes('allowlist')) return { ok: false, code: 'tools-not-allowed', message }
    return { ok: false, code: 'tools-invalid', message }
  }
}

function parsePlanInput(input) {
  if (input === undefined || input === null) {
    return {
      plan: null,
      raw: '',
      error: new Error('缺少 plan：需要一份派发单 JSON 对象或 JSON 文本'),
      code: 'missing-plan',
    }
  }
  if (typeof input === 'string') {
    try {
      return { plan: JSON.parse(input), raw: input, error: null }
    } catch (error) {
      return { plan: null, raw: input, error, code: 'invalid-json' }
    }
  }
  return { plan: input, raw: JSON.stringify(input, null, 2), error: null }
}

/** 读轮次状态；文件缺失或损坏时按「没有历史轮次」处理，校验照常继续。 */
async function readState(file) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    return { attempts: Array.isArray(parsed?.attempts) ? parsed.attempts : [], accepted: parsed?.accepted ?? null }
  } catch {
    return { attempts: [], accepted: null }
  }
}

/** 只留第一轮和最近一轮：两轮原因足够用户拍板，也不让状态文件无限长大。 */
function keepTwoAttempts(attempts) {
  if (attempts.length <= 2) return attempts
  return [attempts[0], attempts[attempts.length - 1]]
}

function renderResult(value) {
  if (value.ok) {
    const lines = [
      `派发单校验通过：${value.tasks} 个任务，最大依赖层宽 ${value.peakParallelism}（上限 ${CENTER_CONCURRENCY}），第 ${value.round} 轮。`,
      `- 本轮目录：${value.runDir}`,
      `- 派发单：${value.plan?.path ?? '（未写盘）'}`,
      `- 顶层留档：${value.plan?.topPath ?? '（未写盘）'}`,
    ]
    if (Array.isArray(value.notes) && value.notes.length > 0) {
      lines.push('- 提示：', ...value.notes.map((note) => `  - ${note.message}`))
    }
    lines.push('', '下一步：按依赖关系与并发上限 2 派发；每个任务完成或失败后调用 center_record 落账。')
    return [{ type: 'text', text: lines.join('\n') }]
  }

  const lines = [`派发单不合格（第 ${value.round} 轮，${value.reasons.length} 条原因）：`, '']
  for (const reason of value.reasons) {
    const where = reason.task ? `[${reason.task}] ` : ''
    const field = reason.field ? `${reason.field}：` : ''
    lines.push(`- ${where}${field}${reason.message}`)
  }
  if (Array.isArray(value.notes) && value.notes.length > 0) {
    lines.push('', '提示（不阻塞）：', ...value.notes.map((note) => `  - ${note.message}`))
  }

  if (value.next === 'ask-user') {
    lines.push('', '下一步：同一轮已经不合格两次，不要再自己重写；把下面两轮原因交给用户拍板（ask_user_question）。')
    for (const attempt of value.rounds ?? []) {
      const summary = attempt.reasons.map((reason) => reason.message).join('；')
      lines.push(`- 第 ${attempt.round} 轮：${summary}`)
    }
  } else {
    lines.push('', '下一步：按上面的原因重写派发单，只重写一次，然后再次调用 center_validate。')
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * 建工具。loadDeps 允许测试注入假数据源，生产走 loadDispatchDeps。
 */
export function createCenterValidateTool(ctx, settings = {}, loadDeps = loadDispatchDeps) {
  return {
    name: 'center_validate',
    description:
      '校验一份调度中心派发单（严格 JSON）：任务数 ≤6、必填字段齐全、route 在可用候选里、tools 在本会话可见、' +
      'depends_on 指向存在的任务且不成环、并发需求不超过中心上限 2。合格则把派发单落进本轮账本 ' +
      '（runs/<yyyymmdd-hhmm>/派发单.md，并在账本顶层覆盖一份最近派发单），作为后续记账与对账的唯一基准；' +
      '不合格则返回逐条结构化原因（task/field/code/message，可直接回灌模型重写）。第一次不合格返回 next:"rewrite"，' +
      '同一轮第二次仍不合格返回 next:"ask-user" 并带上两轮原因。本工具不派发、不改账本里的既有记录。',
    parameters: PARAMETERS,
    output: {
      schema: RESULT_SCHEMA,
      render(_args, value) {
        return renderResult(value)
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const now = new Date()
      const { root, warning } = resolveLatchedLedgerRoot({ workspace: args?.workspace, envName: settings?.ledgerEnv })
      const rootNotes = warning ? [{ task: null, message: warning }] : []
      const parsed = parsePlanInput(args?.plan)

      // 候选路由与工具可见性统一现场重算：派发单校验发生在准备之后，
      // 号池与本会话可见工具可能已经变化，现场判定比读旧的 能力清单.md 更可靠。
      const deps = await loadDeps()
      const capability = await collectCapability({ ctx, exec, now, deps })
      const allow = Array.isArray(capability.store?.toolAllow) ? capability.store.toolAllow : []
      const routes = capability.store ? availableRoutes(capability.store, capability.excluded) : null

      if (!capability.store || typeof deps.resolveDispatchTools !== 'function') {
        // 数据源本身不可用不是模型能改的问题：不消耗重写轮次，直接交用户拍板。
        const reasons = [
          {
            task: null,
            field: 'route',
            code: 'route-data-unavailable',
            message: `路由/工具数据不可用，无法校验派发单：${capability.storeError || deps.error || '调度插件数据模块不可用'}`,
          },
        ]
        return {
          ok: false,
          round: 1,
          next: 'ask-user',
          reasons,
          rounds: [{ round: 1, at: now.toISOString(), reasons }],
          runDir: '',
          plan: null,
          tasks: 0,
          peakParallelism: 0,
          notes: rootNotes,
        }
      }

      const run = await resolveRunDir({ root, now })
      const statePath = join(run.dir, CENTER_VALIDATE_STATE_FILE)
      const state = await readState(statePath)
      const round = state.attempts.length + 1

      const validation = parsed.error
        ? {
            ok: false,
            reasons: [
              {
                task: null,
                field: 'plan',
                code: parsed.code || 'invalid-json',
                message: `${parsed.code === 'missing-plan' ? '派发单缺失' : '派发单不是合法 JSON'}：${parsed.error.message}`,
              },
            ],
            notes: [],
            tasks: 0,
            peakParallelism: 0,
          }
        : validateDispatchPlan(parsed.plan, {
            routes,
            excluded: capability.excluded,
            resolveTools: (spec) => resolveToolSpec({ deps, ctx, exec, allow, spec }),
          })

      if (validation.ok) {
        // Different task ids can sanitize to the same record filename; reject
        // the plan before records for one task can be counted for another.
        const seenSafeIds = new Map()
        const planTasks = Array.isArray(parsed.plan?.tasks) ? parsed.plan.tasks : []
        for (const item of planTasks) {
          const id = item !== null && typeof item === 'object' && typeof item.id === 'string' ? item.id.trim() : ''
          if (id === '') continue
          const safe = safeTaskId(id)
          const previous = seenSafeIds.get(safe)
          if (previous !== undefined && previous !== id) {
            validation.ok = false
            validation.reasons.push({
              task: id,
              field: 'id',
              code: 'task-id-collision',
              message: `任务 ${previous} 与 ${id} 会映射到同一个记录文件名，请改成可区分的标识`,
            })
          } else if (previous === undefined) {
            seenSafeIds.set(safe, id)
          }
        }
      }

      if (!validation.ok) {
        const record = { round, at: now.toISOString(), reasons: validation.reasons }
        const attempts = keepTwoAttempts([...state.attempts, record])
        // 保留既有 accepted：不合格的派发单不能把上一版有效基准从状态里冲掉。
        await writeAtomic(statePath, `${JSON.stringify({ attempts, accepted: state.accepted ?? null }, null, 2)}\n`)
        return {
          ok: false,
          round,
          next: round >= 2 ? 'ask-user' : 'rewrite',
          reasons: validation.reasons,
          rounds: attempts,
          runDir: run.dir,
          plan: null,
          tasks: validation.tasks,
          peakParallelism: validation.peakParallelism,
          notes: [...rootNotes, ...validation.notes],
        }
      }

      const content = renderDispatchPlan(parsed.plan, { raw: parsed.raw, now })
      const planPath = join(run.dir, FILE_PLAN)
      // 同一轮已经写过派发单时，旧版留备份再覆盖：基准变更必须可追溯。
      // 不依赖 校验状态.json（它可能丢失或损坏）；目标文件存在就以备份方式写。
      const notes = [...rootNotes, ...validation.notes]
      const { backup } = await writeWithBackup(planPath, content, { now })
      if (backup) notes.push({ task: null, message: `本轮上一版派发单已备份为 ${backup}` })
      // 规格「顶层固定文件」要求账本顶层也留一份最近一轮的派发单。
      const topPath = join(root, FILE_PLAN)
      await writeSnapshot(topPath, content)
      // 通过即视为这一轮重写结束，轮次归零；历史失败留在返回值的 rounds 里。
      await writeAtomic(
        statePath,
        `${JSON.stringify({ attempts: [], accepted: { at: now.toISOString(), tasks: validation.tasks, path: planPath } }, null, 2)}\n`,
      )

      return {
        ok: true,
        round,
        next: 'run',
        reasons: [],
        rounds: state.attempts,
        runDir: run.dir,
        plan: { path: planPath, topPath },
        tasks: validation.tasks,
        peakParallelism: validation.peakParallelism,
        notes,
      }
    },
  }
}

export { PARAMETERS as CENTER_VALIDATE_PARAMETERS }