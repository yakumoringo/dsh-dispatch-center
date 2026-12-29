import { CENTER_CONCURRENCY, escapeCell, stationKey } from './capability.js'

/**
 * 派发单的机械校验与渲染（纯函数，不碰 IO，方便单测）。
 *
 * 派发单是总指挥要提交的严格 JSON：`{ tasks: [...] }`，每个任务必须写清目标、背景、
 * 路由、工具、验收标准与期望输出。校验只回答「这份派发单能不能当本轮基准」，
 * 不派发、不落账——落盘与轮次在 `center-validate.js` 里。
 *
 * 路由与工具可见性由调用方现场算好传进来，而不是在本文件里读快照：
 * 派发单校验发生在准备之后，号池和本会话可见工具可能已经变化，现场判定更可靠。
 */

/** 一轮最多派发 6 个任务（规格「派发单契约」）。 */
export const PLAN_MAX_TASKS = 6

/**
 * 任务的必填字段。`depends_on` 可以不写（等价于无依赖），写了就必须是任务标识数组。
 * label 是给模型和用户看的中文字段名，错误信息里带上它，回灌重写时才改得动。
 */
export const TASK_REQUIRED_FIELDS = [
  { name: 'id', label: '任务标识' },
  { name: 'goal', label: '目标' },
  { name: 'context', label: '必要背景' },
  { name: 'route', label: '路由（provider + model）' },
  { name: 'tools', label: '工具预设或工具名' },
  { name: 'acceptance', label: '验收标准' },
  { name: 'output_format', label: '期望输出格式' },
]

export function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function previewList(items, limit = 6) {
  const list = Array.isArray(items) ? items : []
  if (list.length === 0) return ''
  const head = list.slice(0, limit).join('、')
  return list.length > limit ? `${head} 等 ${list.length} 条` : head
}

/** 任务标识；缺失时返回空串。 */
export function taskIdOf(task) {
  return isPlainObject(task) ? textOf(task.id) : ''
}

/**
 * 找出一条依赖环，返回 `[T1, T2, T3, T1]` 这样的闭合路径；无环返回 null。
 * 只沿着「存在且写了 id」的任务连边，缺失的依赖由 depends-on-unknown 单独报。
 */
export function findDependencyCycle(tasks) {
  const list = Array.isArray(tasks) ? tasks.filter(isPlainObject) : []
  const ids = new Set()
  for (const task of list) {
    const id = taskIdOf(task)
    if (id) ids.add(id)
  }

  const graph = new Map()
  for (const task of list) {
    const id = taskIdOf(task)
    if (!id) continue
    const dependencies = Array.isArray(task.depends_on)
      ? task.depends_on.filter((item) => typeof item === 'string' && ids.has(item.trim()))
      : []
    graph.set(id, dependencies.map((item) => item.trim()))
  }

  const state = new Map()
  const stack = []
  let cycle = null

  const visit = (id) => {
    if (cycle) return
    if (state.get(id) === 'visiting') {
      cycle = stack.slice(stack.indexOf(id)).concat(id)
      return
    }
    if (state.get(id) === 'done') return
    state.set(id, 'visiting')
    stack.push(id)
    for (const dependency of graph.get(id) ?? []) visit(dependency)
    stack.pop()
    state.set(id, 'done')
  }

  for (const id of graph.keys()) {
    visit(id)
    if (cycle) break
  }
  return cycle
}

/**
 * 沿依赖分层后的最大依赖层宽：同一层里能同时跑的任务数（是层宽，不是同轮最多任务数）。
 * 只做提示与「并发需求是否超过上限」的佐证，不参与拒绝判定（拒绝靠显式 concurrency）。
 */
export function computePeakParallelism(tasks) {
  const list = Array.isArray(tasks) ? tasks.filter(isPlainObject) : []
  const graph = new Map()
  for (const task of list) {
    const id = taskIdOf(task)
    if (!id) continue
    const dependencies = Array.isArray(task.depends_on)
      ? task.depends_on.filter((item) => typeof item === 'string' && item.trim() !== id)
      : []
    graph.set(id, dependencies.map((item) => item.trim()))
  }

  const depths = new Map()
  const depthOf = (id, seen) => {
    if (depths.has(id)) return depths.get(id)
    if (seen.has(id)) return 0
    seen.add(id)
    const dependencies = (graph.get(id) ?? []).filter((item) => graph.has(item))
    const depth = dependencies.length === 0 ? 0 : 1 + Math.max(...dependencies.map((item) => depthOf(item, seen)))
    seen.delete(id)
    depths.set(id, depth)
    return depth
  }

  const counts = new Map()
  for (const id of graph.keys()) {
    const depth = depthOf(id, new Set())
    counts.set(depth, (counts.get(depth) ?? 0) + 1)
  }
  return counts.size === 0 ? 0 : Math.max(...counts.values())
}

/** route 的展示文本：`provider/model`，缺失时写明缺哪半边。 */
function routeText(route) {
  if (!isPlainObject(route)) return '未指定'
  const provider = textOf(route.provider)
  const model = textOf(route.model)
  if (provider && model) return `${provider}/${model}`
  return `缺 ${provider ? 'model' : 'provider'}`
}

function toolsText(tools) {
  if (Array.isArray(tools)) return tools.length === 0 ? 'none' : tools.join('、')
  if (typeof tools === 'string' && tools.trim()) return tools.trim()
  return '未指定'
}

function dependenciesText(dependsOn) {
  if (!Array.isArray(dependsOn) || dependsOn.length === 0) return '无'
  return dependsOn.join('、')
}

/** 原文可能自带反引号，围栏按最长连读反引号加长，避免提前闭合。 */
function fencedJson(text) {
  const body = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\s+$/, '')
  const runs = body.match(/`+/g) ?? []
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0)
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return `${fence}json\n${body}\n${fence}`
}

/**
 * 渲染 `派发单.md`：人看的一览与详情在前，机器复读的原文 JSON 在后。
 * 原文必须原样留档——对账时要能回答「当时到底派了什么」，而不是渲染后的转述。
 */
export function renderDispatchPlan(plan, { raw = '', now = new Date() } = {}) {
  const tasks = Array.isArray(plan?.tasks) ? plan.tasks.filter(isPlainObject) : []
  const peak = computePeakParallelism(tasks)
  const lines = [
    '# 派发单',
    '',
    `> 由 center_validate 校验通过后落盘；本轮派发、记账与对账都以本文件为唯一基准。生成时间：${new Date(now).toISOString()}`,
    `> 任务数：${tasks.length}；最大依赖层宽：${peak}（这是依赖层宽，不是同轮最多任务数；中心并发上限 ${CENTER_CONCURRENCY}）`,
    '',
    '## 任务一览',
    '',
    '| 任务 | 目标 | 路由 | 工具 | 依赖 |',
    '| --- | --- | --- | --- | --- |',
  ]

  for (const task of tasks) {
    lines.push(
      `| ${escapeCell(textOf(task.id))} | ${escapeCell(textOf(task.goal))} | ${escapeCell(routeText(task.route))} | ` +
        `${escapeCell(toolsText(task.tools))} | ${escapeCell(dependenciesText(task.depends_on))} |`,
    )
  }

  lines.push('', '## 任务详情')
  for (const task of tasks) {
    lines.push(
      '',
      `### ${textOf(task.id)} — ${textOf(task.goal)}`,
      '',
      `- 路由：${routeText(task.route)}`,
      `- 工具：${toolsText(task.tools)}`,
      `- 依赖：${dependenciesText(task.depends_on)}`,
      `- 验收标准：${textOf(task.acceptance)}`,
      `- 期望输出：${textOf(task.output_format)}`,
      '',
      '#### 背景',
      '',
      textOf(task.context),
    )
  }

  lines.push('', '## 派发单原文（JSON）', '', fencedJson(raw || JSON.stringify(plan, null, 2)), '')
  return lines.join('\n')
}

/**
 * 机械校验一份派发单，返回结构化原因清单。
 *
 * 参数：
 * - `routes`：可用候选路由 `[{ provider, model, key }]`，由调用方现场重算并剔除本会话
 *   自己的模型；传 null 表示号池数据不可用（此时只报 route-data-unavailable）。
 * - `excluded`：不参与派发的 `provider/model`（本会话模型），用于给出更准确的错误。
 * - `resolveTools(spec)`：把 tools 字段解析成 `{ ok:true, names, missing, skipped }`
 *   或 `{ ok:false, code, message }`，由调用方用调度插件的能力解析现场算。
 *
 * 返回 `{ ok, reasons, notes, tasks, peakParallelism }`；`notes` 是可放行的提示
 * （例如 read/write 预设里有些工具本会话没有），不进拒绝原因。
 */
export function validateDispatchPlan(plan, options = {}) {
  const {
    routes = null,
    excluded = [],
    resolveTools = null,
    maxTasks = PLAN_MAX_TASKS,
    maxConcurrency = CENTER_CONCURRENCY,
  } = options
  const reasons = []
  const notes = []

  if (!isPlainObject(plan)) {
    return {
      ok: false,
      reasons: [{ task: null, field: 'plan', code: 'plan-not-object', message: '派发单必须是 JSON 对象，且带 tasks 数组' }],
      notes,
      tasks: 0,
      peakParallelism: 0,
    }
  }

  const tasks = plan.tasks
  if (!Array.isArray(tasks)) {
    return {
      ok: false,
      reasons: [{ task: null, field: 'tasks', code: 'tasks-not-array', message: '派发单的 tasks 必须是数组' }],
      notes,
      tasks: 0,
      peakParallelism: 0,
    }
  }

  if (tasks.length === 0) {
    reasons.push({ task: null, field: 'tasks', code: 'tasks-empty', message: '派发单至少要有一个任务' })
  }
  if (tasks.length > maxTasks) {
    reasons.push({
      task: null,
      field: 'tasks',
      code: 'task-count-exceeded',
      message: `派发单最多 ${maxTasks} 个任务，当前 ${tasks.length} 个（超出 ${tasks.length - maxTasks} 个）；请合并或删减后再提交`,
    })
  }

  // 并发需求：显式写了就必须 ≤ 中心上限；没写按实际依赖关系跑。
  const demand = plan.concurrency ?? plan.max_concurrency
  if (demand !== undefined && demand !== null) {
    if (!Number.isInteger(demand) || demand < 1) {
      reasons.push({
        task: null,
        field: 'concurrency',
        code: 'invalid-concurrency',
        message: `派发单的并发需求必须是 ≥1 的整数，当前是 ${JSON.stringify(demand)}`,
      })
    } else if (demand > maxConcurrency) {
      reasons.push({
        task: null,
        field: 'concurrency',
        code: 'concurrency-exceeded',
        message: `派发单要求并发 ${demand}，中心并发上限是 ${maxConcurrency}；请分成串行波次或降到上限以内`,
      })
    }
  }

  const excludedSet = new Set(Array.isArray(excluded) ? excluded : [])
  const routeKeys = new Set()
  if (Array.isArray(routes)) {
    for (const route of routes) {
      if (!isPlainObject(route)) continue
      const provider = textOf(route.provider)
      const model = textOf(route.model)
      if (provider && model) routeKeys.add(route.key || stationKey(provider, model))
    }
  } else {
    reasons.push({
      task: null,
      field: 'route',
      code: 'route-data-unavailable',
      message: '号池路由数据不可用，无法校验派发单里的 route',
    })
  }

  // 先收集任务标识，后面的 depends_on 判定要拿它当全集。
  const ids = new Set()
  for (const task of tasks) {
    const id = taskIdOf(task)
    if (!id) continue
    if (ids.has(id)) {
      reasons.push({
        task: id,
        field: 'id',
        code: 'duplicate-task-id',
        message: `任务标识 ${id} 重复，每个任务的 id 必须唯一`,
      })
      continue
    }
    ids.add(id)
  }

  tasks.forEach((task, index) => {
    const label = taskIdOf(task) || `第 ${index + 1} 个任务`
    if (!isPlainObject(task)) {
      reasons.push({ task: label, field: null, code: 'task-not-object', message: `${label} 不是对象` })
      return
    }

    for (const field of TASK_REQUIRED_FIELDS) {
      const value = task[field.name]
      if (field.name === 'route') {
        if (!isPlainObject(value)) {
          reasons.push({
            task: label,
            field: 'route',
            code: 'missing-field',
            message: `任务 ${label} 缺少必填字段 route（${field.label}）`,
          })
        } else if (!textOf(value.provider) || !textOf(value.model)) {
          reasons.push({
            task: label,
            field: 'route',
            code: 'missing-field',
            message: `任务 ${label} 的 route 必须同时写 provider 与 model，当前缺 ${textOf(value.provider) ? 'model' : 'provider'}`,
          })
        }
        continue
      }
      if (field.name === 'tools') {
        const missingTools =
          value === undefined || value === null || (typeof value === 'string' && textOf(value) === '')
        if (missingTools) {
          reasons.push({
            task: label,
            field: 'tools',
            code: 'missing-field',
            message: `任务 ${label} 缺少必填字段 tools（${field.label}）`,
          })
        }
        continue
      }
      if (typeof value !== 'string' || textOf(value) === '') {
        reasons.push({
          task: label,
          field: field.name,
          code: 'missing-field',
          message: `任务 ${label} 缺少必填字段 ${field.name}（${field.label}）`,
        })
      }
    }

    if (isPlainObject(task.route) && textOf(task.route.provider) && textOf(task.route.model)) {
      const key = stationKey(textOf(task.route.provider), textOf(task.route.model))
      if (excludedSet.has(key)) {
        reasons.push({
          task: label,
          field: 'route',
          code: 'route-self',
          message: `任务 ${label} 的路由 ${key} 是本会话自己的模型，不能派给自己`,
        })
      } else if (Array.isArray(routes) && !routeKeys.has(key)) {
        reasons.push({
          task: label,
          field: 'route',
          code: 'route-not-available',
          message: `任务 ${label} 的路由 ${key} 不在可用候选里（可用：${previewList([...routeKeys]) || '无'}）`,
        })
      }
    }

    const toolsSpec = task.tools
    if (toolsSpec !== undefined && toolsSpec !== null && typeof resolveTools === 'function') {
      let resolved
      try {
        resolved = resolveTools(toolsSpec)
      } catch (error) {
        resolved = { ok: false, code: 'tools-invalid', message: error?.message || String(error) }
      }
      if (!resolved || resolved.ok === false) {
        reasons.push({
          task: label,
          field: 'tools',
          code: resolved?.code || 'tools-invalid',
          message: `任务 ${label} 的 tools 无法解析：${resolved?.message || '未知原因'}`,
        })
      } else if (Array.isArray(toolsSpec)) {
        const missing = Array.isArray(resolved.missing) ? resolved.missing : []
        const skipped = Array.isArray(resolved.skipped) ? resolved.skipped : []
        if (missing.length > 0) {
          reasons.push({
            task: label,
            field: 'tools',
            code: 'tools-not-visible',
            message: `任务 ${label} 的工具在本会话不可见：${previewList(missing)}`,
          })
        }
        if (skipped.length > 0) {
          reasons.push({
            task: label,
            field: 'tools',
            code: 'tools-forbidden',
            message: `任务 ${label} 的工具不能授予执行者：${previewList(skipped)}`,
          })
        }
      } else {
        const names = Array.isArray(resolved.names) ? resolved.names : []
        const missing = Array.isArray(resolved.missing) ? resolved.missing : []
        const presetName = textOf(String(toolsSpec))
        if (presetName !== 'none' && names.length === 0) {
          // 预设名合法、但本会话一个工具都授予不了——执行者将手无寸铁，直接拒绝。
          reasons.push({
            task: label,
            field: 'tools',
            code: 'tools-not-visible',
            message: `任务 ${label} 的 tools 预设 "${toolsSpec}" 在本会话解析不到任何可授予工具（缺失：${previewList(missing) || '全部'}）`,
          })
        } else if (presetName !== 'none' && missing.length > 0) {
          // 预设里的工具本会话没有，属于正常降级（执行者少几件工具），放行但要提示。
          notes.push({
            task: label,
            message: `任务 ${label} 的 tools 预设 "${toolsSpec}" 有 ${missing.length} 个工具在本会话不可见，不会授予：${previewList(missing)}`,
          })
        }
      }
    }

    if (task.depends_on !== undefined) {
      const dependencies = task.depends_on
      if (!Array.isArray(dependencies) || dependencies.some((item) => typeof item !== 'string' || textOf(item) === '')) {
        reasons.push({
          task: label,
          field: 'depends_on',
          code: 'invalid-depends-on',
          message: `任务 ${label} 的 depends_on 必须是任务标识数组`,
        })
      } else {
        for (const dependency of dependencies) {
          if (!ids.has(dependency.trim())) {
            reasons.push({
              task: label,
              field: 'depends_on',
              code: 'depends-on-unknown',
              message: `任务 ${label} 依赖不存在的任务 ${dependency}`,
            })
          }
        }
      }
    }
  })

  const cycle = findDependencyCycle(tasks)
  if (cycle) {
    reasons.push({
      task: cycle[0],
      field: 'depends_on',
      code: 'dependency-cycle',
      message: `依赖成环：${cycle.join(' → ')}；环上的任务永远等不到前置完成，必须拆开`,
      cycle,
    })
  }

  const peakParallelism = computePeakParallelism(tasks)
  if (peakParallelism > maxConcurrency) {
    // 不拒绝：中心自己按上限分波跑，只是要让总指挥知道别指望同时起飞。
    notes.push({
      task: null,
      message: `按依赖分层最多可同时跑 ${peakParallelism} 个任务（即最大依赖层宽），超过中心并发上限 ${maxConcurrency}，实际会分波执行`,
    })
  }

  return {
    ok: reasons.length === 0,
    reasons,
    notes,
    tasks: tasks.length,
    peakParallelism,
  }
}