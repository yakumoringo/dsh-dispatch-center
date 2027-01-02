import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { extractPlanRaw, listTaskRecordFiles, readRecordMeta } from './center-record.js'
import { FILE_PLAN, resolveLatchedLedgerRoot } from './ledger.js'
import { isPlainObject } from './plan.js'
import { readRunDir } from './run-dir.js'

/**
 * center_status：只读对账。
 *
 * 拿「本轮派发单」当唯一基准，逐任务比对账本，把三类缺口摊开：
 *   1. 派了但没记录：派发单里有，账本里没有它的记录文件；
 *   2. 记了没验收：有记录，但最新一条记录的「判定」后面没有验收原文；
 *   3. 单里有但从没派发：没有记录，且派发单自己标了「还没派」。
 *
 * 第 3 类依赖派发单里的派发标记，而派发单是严格 JSON 契约、标准字段里并没有
 * 这个标记。所以标记不存在时**显式降级**：第三类不列、说明判据不可用，
 * 无记录的任务全部计入第 1 类——宁可把缺口说重，也不瞎猜哪些根本没派。
 *
 * 本工具绝不写入：不建目录、不写文件、不改指针。本轮目录用 readRunDir 只读取。
 */

export const BASELINE_RUN = 'run-plan'
export const BASELINE_TOP = 'top-plan'
export const BASELINE_NONE = 'none'

/** 派发标记里表示「已经派出去/在跑」的取值。 */
const DISPATCHED_FLAGS = new Set([
  'dispatched',
  'running',
  'started',
  'in-flight',
  'inflight',
  '已派发',
  '派发中',
  '进行中',
  '在跑',
])

/** 派发标记里表示「还没派」的取值。 */
const UNDISPATCHED_FLAGS = new Set([
  'pending',
  'planned',
  'queued',
  'not-dispatched',
  'undispatched',
  '未派发',
  '未开始',
  '待派发',
  '排队中',
])

const PARAMETERS = {
  type: 'object',
  properties: {
    workspace: {
      type: 'string',
      description: '未设账本根环境变量时，显式 workspace 生效并供本进程后续省略 workspace 的调用沿用；没有记录时才用当前工作目录。',
    },
  },
  required: [],
  additionalProperties: false,
}

const RESULT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    readonly: { type: 'boolean', description: '恒为 true：本工具只读，不写任何文件。' },
    baseline: {
      type: 'string',
      enum: [BASELINE_RUN, BASELINE_TOP, BASELINE_NONE],
      description: '本轮派发单 / 账本顶层最近派发单 / 没有可用的派发单。',
    },
    runDir: { oneOf: [{ type: 'string' }, { type: 'null' }], description: '只读解析到的本轮目录；没有时为 null。' },
    runName: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    planPath: { oneOf: [{ type: 'string' }, { type: 'null' }], description: '实际用来对账的派发单.md 路径。' },
    progress: {
      type: 'object',
      properties: {
        total: { type: 'number' },
        recorded: { type: 'number' },
        accepted: { type: 'number', description: '有记录且验收原文非空的任务数。' },
        gapCount: { type: 'number' },
        complete: { type: 'boolean' },
      },
      required: ['total', 'recorded', 'accepted', 'gapCount', 'complete'],
      additionalProperties: true,
    },
    gaps: {
      type: 'object',
      properties: {
        dispatchedNotRecorded: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              taskId: { type: 'string' },
              goal: { type: 'string' },
              marker: { type: 'string', description: 'dispatched / unknown：派发标记指向已派或不可用。' },
            },
            required: ['taskId', 'goal'],
            additionalProperties: true,
          },
        },
        recordedNotAccepted: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              taskId: { type: 'string' },
              goal: { type: 'string' },
              record: { type: 'string' },
              attempts: { type: 'number' },
              reason: { type: 'string' },
            },
            required: ['taskId', 'goal', 'record', 'reason'],
            additionalProperties: true,
          },
        },
        neverDispatched: {
          type: 'array',
          items: {
            type: 'object',
            properties: { taskId: { type: 'string' }, goal: { type: 'string' } },
            required: ['taskId', 'goal'],
            additionalProperties: true,
          },
        },
        neverDispatchedAvailable: {
          type: 'boolean',
          description: '派发单里是否有可用的派发标记；没有时第三类判据不可用。',
        },
      },
      required: ['dispatchedNotRecorded', 'recordedNotAccepted', 'neverDispatched', 'neverDispatchedAvailable'],
      additionalProperties: true,
    },
    ledger: {
      type: 'object',
      properties: {
        root: { type: 'string' },
        exists: { type: 'boolean' },
        runs: { type: 'number', description: 'runs/ 下真实存在的轮次目录数。' },
        fileCount: { type: 'number' },
        totalBytes: { type: 'number' },
        backup: {
          type: 'object',
          properties: {
            exists: { type: 'boolean' },
            count: { type: 'number' },
            latest: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          },
          required: ['exists', 'count', 'latest'],
          additionalProperties: true,
        },
      },
      required: ['root', 'exists', 'runs', 'fileCount', 'totalBytes', 'backup'],
      additionalProperties: true,
    },
    notes: { type: 'array', items: { type: 'string' } },
    warnings: { type: 'array', items: { type: 'string' } },
  },
  required: ['ok', 'readonly', 'baseline', 'runDir', 'runName', 'planPath', 'progress', 'gaps', 'ledger', 'notes', 'warnings'],
  additionalProperties: true,
}

/** 账本里的备份文件：`<原名>.bak-<yyyymmdd>-<hhmmss>[-序号]`。 */
const BACKUP_PATTERN = /\.bak-[0-9]{8}-[0-9]{6}(?:-[0-9]+)?$/
const RUN_DIR_PATTERN = /^\d{8}-\d{4}(?:-\d+)?$/

const DISPATCH_MARKER_KEYS = ['dispatched', 'started', 'dispatch', 'dispatch_status', 'status', 'state']

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function normalizeFlag(value) {
  return String(value ?? '').trim().toLowerCase()
}

function unknownMarker() {
  return { known: false, dispatched: null }
}

/**
 * 把一个派发标记的值归一成 `{ known, dispatched }`。
 * 只认明确语义：布尔、约定词表、带 dispatched/status 的对象、带 *_at 的时间戳。
 * 认不出来就返回 known:false，绝不把「看着像」当「已派发」。
 */
function markerFromValue(value) {
  if (typeof value === 'boolean') return { known: true, dispatched: value }
  if (typeof value === 'string') {
    const flag = normalizeFlag(value)
    if (DISPATCHED_FLAGS.has(flag)) return { known: true, dispatched: true }
    if (UNDISPATCHED_FLAGS.has(flag)) return { known: true, dispatched: false }
    return unknownMarker()
  }
  if (isPlainObject(value)) {
    for (const key of ['dispatched', 'started', 'running']) {
      if (typeof value[key] === 'boolean') return { known: true, dispatched: value[key] }
    }
    for (const key of ['status', 'state']) {
      const inner = markerFromValue(value[key])
      if (inner.known) return inner
    }
    if (textOf(value.at) || textOf(value.dispatched_at) || textOf(value.started_at)) {
      return { known: true, dispatched: true }
    }
  }
  return unknownMarker()
}

/**
 * 判断一个任务在派发单里有没有「已派发」的标记。
 * 优先看计划级 `dispatched_tasks`（名单就是判据，名单外=还没派），
 * 再看任务级字段；都没有就 known:false。
 */
export function dispatchMarkerOf(task, plan = null) {
  if (!isPlainObject(task)) return unknownMarker()
  if (Array.isArray(plan?.dispatched_tasks)) {
    const id = textOf(task.id)
    const listed = plan.dispatched_tasks.some((item) => textOf(item) === id)
    return { known: true, dispatched: listed }
  }
  for (const key of DISPATCH_MARKER_KEYS) {
    if (task[key] === undefined) continue
    const marker = markerFromValue(task[key])
    if (marker.known) return marker
  }
  if (textOf(task.dispatched_at) || textOf(task.started_at)) return { known: true, dispatched: true }
  return unknownMarker()
}

/** 派发单里有没有任何可用的派发标记（决定第三类缺口能不能列）。 */
export function planHasDispatchMarker(plan, tasks = []) {
  if (Array.isArray(plan?.dispatched_tasks)) return true
  return tasks.some((task) => dispatchMarkerOf(task, null).known)
}

/** 读一份派发单.md，取出围栏里的原文 JSON；读不到/坏了返回 null 或带 error 的部分结果。 */
function isValidPlanShape(plan) {
  return isPlainObject(plan) && Array.isArray(plan.tasks) && plan.tasks.length > 0
}

async function readPlanAt(path) {
  let markdown
  try {
    markdown = await readFile(path, 'utf8')
  } catch {
    return null
  }
  const raw = extractPlanRaw(markdown)
  if (!raw) return { path, plan: null, error: '派发单.md 里找不到「派发单原文（JSON）」围栏，无法对账' }
  try {
    const plan = JSON.parse(raw)
    if (!isValidPlanShape(plan)) {
      return { path, plan: null, error: '派发单原文 JSON 不是有效的派发单（需要含非空 tasks 数组的对象），无法对账' }
    }
    return { path, plan, error: null, markdown }
  } catch (error) {
    return { path, plan: null, error: `派发单原文 JSON 解析失败：${error?.message || error}` }
  }
}

function tasksOf(plan) {
  return Array.isArray(plan?.tasks) ? plan.tasks.filter(isPlainObject) : []
}

async function collectRecords(runDir, tasks) {
  const map = new Map()
  for (const task of tasks) {
    const id = textOf(task.id)
    if (!id) continue
    const records = runDir ? await listTaskRecordFiles(runDir, id) : []
    map.set(id, records)
  }
  return map
}

/** 账本自身的情况：文件数、总字节、轮次目录数、备份是否存在。纯只读遍历。 */
async function collectLedgerStats(root) {
  const rootStat = await stat(root).catch(() => null)
  if (!rootStat || !rootStat.isDirectory()) {
    return {
      root,
      exists: false,
      runs: 0,
      fileCount: 0,
      totalBytes: 0,
      backup: { exists: false, count: 0, latest: null },
    }
  }

  let runs = 0
  let fileCount = 0
  let totalBytes = 0
  const backups = []

  const walk = async (current, prefix) => {
    let items
    try {
      items = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const item of items) {
      const full = join(current, item.name)
      const rel = `${prefix}${item.name}`
      if (item.isDirectory()) {
        if (prefix === 'runs/' && RUN_DIR_PATTERN.test(item.name)) runs += 1
        await walk(full, `${rel}/`)
        continue
      }
      fileCount += 1
      totalBytes += (await stat(full)).size
      if (BACKUP_PATTERN.test(item.name)) backups.push(rel)
    }
  }
  await walk(root, '')

  backups.sort()
  return {
    root,
    exists: true,
    runs,
    fileCount,
    totalBytes,
    backup: {
      exists: backups.length > 0,
      count: backups.length,
      latest: backups.length > 0 ? backups[backups.length - 1] : null,
    },
  }
}

function runNameOrder(left, right) {
  const parse = (name) => {
    const match = name.match(/^(\d{8}-\d{4})(?:-(\d+))?$/)
    return { base: match[1], seq: match[2] ? Number(match[2]) : 1 }
  }
  const a = parse(left)
  const b = parse(right)
  if (a.base !== b.base) return a.base < b.base ? -1 : 1
  return a.seq - b.seq
}

/** Find the run directory whose plan copy is byte-identical to the top-level plan. */
async function findRunDirOwningPlan(root, markdown) {
  let items
  try {
    items = await readdir(join(root, 'runs'), { withFileTypes: true })
  } catch {
    return null
  }
  const names = items
    .filter((item) => item.isDirectory() && RUN_DIR_PATTERN.test(item.name))
    .map((item) => item.name)
    .sort(runNameOrder)
    .reverse()
  for (const name of names) {
    const dir = join(root, 'runs', name)
    let text
    try {
      text = await readFile(join(dir, FILE_PLAN), 'utf8')
    } catch {
      continue
    }
    if (text === markdown) return dir
  }
  return null
}

/**
 * 只读对账。先后顺序固定：先找基准（本轮派发单 → 账本顶层派发单），
 * 再解析账本记录，最后算进度与缺口——同一状态重复调用输出必须一模一样。
 */
export function createCenterStatusTool(_ctx, settings = {}) {
  return {
    name: 'center_status',
    description:
      '只读对账：以本轮派发单为唯一基准，列出「派了但没记录」「记了没验收」「单里有但从没派发」三类缺口，并报本轮进度（总数/已完成/有缺口）与账本体积、文件数、备份是否存在。不写入任何文件；本轮目录不存在或账本为空时按缺口全列/无基准可对账返回，不报错。',
    parameters: PARAMETERS,
    output: {
      schema: RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderResult(value) }],
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const { root, warning } = resolveLatchedLedgerRoot({ workspace: args?.workspace, envName: settings?.ledgerEnv })
      const notes = []
      const warnings = warning ? [warning] : []

      const ledger = await collectLedgerStats(root)
      const run = await readRunDir({ root })

      // 基准优先级：本轮派发单 -> 账本顶层最近派发单。
      const candidates = []
      if (run) candidates.push({ path: join(run.dir, FILE_PLAN), baseline: BASELINE_RUN })
      candidates.push({ path: join(root, FILE_PLAN), baseline: BASELINE_TOP })

      let baseline = BASELINE_NONE
      let planPath = null
      let plan = null
      let planMarkdown = null
      let brokenPlans = 0
      for (const candidate of candidates) {
        const found = await readPlanAt(candidate.path)
        if (!found) continue
        if (found.error) {
          // A plan file that exists but cannot be parsed is not a valid
          // baseline: reporting it as "0 tasks" would hide every gap. Try the
          // next candidate (the ledger-top plan), else report no baseline.
          warnings.push(found.error)
          brokenPlans += 1
          continue
        }
        baseline = candidate.baseline
        planPath = candidate.path
        plan = found.plan
        planMarkdown = found.markdown
        break
      }

      if (baseline === BASELINE_NONE) {
        notes.push(
          brokenPlans > 0
            ? '账本里找到了派发单.md 但无法解析（见告警），无基准可对账，缺口无法计算。'
            : '账本里没有可用的派发单（本轮目录与账本顶层都没有 派发单.md），无基准可对账，缺口无法计算。',
        )
      } else if (baseline === BASELINE_TOP) {
        notes.push(
          run
            ? '本轮目录里没有派发单.md，改用账本顶层的最近派发单作基准（可能来自上一轮）。'
            : '没有本轮目录（runs/.current-run.json 缺失或指向的目录不存在），改用账本顶层的最近派发单作基准。',
        )
      }

      const tasks = tasksOf(plan)
      const markerAvailable = baseline !== BASELINE_NONE && planHasDispatchMarker(plan, tasks)
      // Records must come from the run the baseline plan belongs to. A top-level
      // fallback plan is usually from an earlier round; collecting the current
      // (plan-less) run's records would mix two rounds and misreport gaps.
      let recordsDir = run?.dir ?? null
      if (baseline === BASELINE_TOP) {
        // Reuse the markdown read by readPlanAt: a second read could pair the
        // old parsed plan with a newer top-level file and the wrong run dir.
        recordsDir = planMarkdown === null ? null : await findRunDirOwningPlan(root, planMarkdown)
        if (recordsDir !== null) {
          notes.push(`顶层最近派发单匹配到历史轮次目录 ${recordsDir}，按该轮记录对账。`)
        }
      }
      const recordsByTask = await collectRecords(recordsDir, tasks)

      const dispatchedNotRecorded = []
      const recordedNotAccepted = []
      const neverDispatched = []
      let recordedCount = 0
      let acceptedCount = 0

      for (const task of tasks) {
        const taskId = textOf(task.id) || '（未命名任务）'
        const goal = textOf(task.goal)
        const records = recordsByTask.get(textOf(task.id)) ?? []

        if (records.length === 0) {
          const marker = dispatchMarkerOf(task, plan)
          if (markerAvailable && marker.known && marker.dispatched === false) {
            neverDispatched.push({ taskId, goal })
          } else {
            if (markerAvailable && !marker.known) {
              notes.push(`任务 ${taskId} 没有可用的派发标记，按保守口径归入「派了但没记录」。`)
            }
            dispatchedNotRecorded.push({ taskId, goal, marker: marker.known && marker.dispatched ? 'dispatched' : 'unknown' })
          }
          continue
        }

        recordedCount += 1
        const latest = records[records.length - 1]
        const meta = await readRecordMeta(latest.path)
        if (meta.acceptance) {
          acceptedCount += 1
          continue
        }
        recordedNotAccepted.push({
          taskId,
          goal,
          record: latest.path,
          attempts: records.length,
          reason:
            meta.verdict === 'unknown'
              ? '记录里的验收结论为空（判定：待判定，没有验收原文）'
              : '记录里有判定但没有验收原文',
        })
      }

      if (baseline !== BASELINE_NONE && !markerAvailable) {
        notes.push(
          '派发单没有可用的派发标记（dispatched/started/status 或 dispatched_tasks），「单里有但从没派发」这一类判据不可用、无法判定，未列出；无记录的任务全部计入「派了但没记录」。',
        )
      }

      const gapCount = dispatchedNotRecorded.length + recordedNotAccepted.length + neverDispatched.length
      const progress = {
        total: tasks.length,
        recorded: recordedCount,
        accepted: acceptedCount,
        gapCount,
        complete: baseline !== BASELINE_NONE && tasks.length > 0 && gapCount === 0,
      }

      return {
        ok: true,
        readonly: true,
        baseline,
        runDir: run?.dir ?? null,
        runName: run?.name ?? null,
        planPath,
        progress,
        gaps: {
          dispatchedNotRecorded,
          recordedNotAccepted,
          neverDispatched,
          neverDispatchedAvailable: markerAvailable,
        },
        ledger,
        notes,
        warnings,
      }
    },
  }
}

/** 把对账结果摊成给人看的多行文本（不写文件，只作为工具输出）。 */
function renderResult(value) {
  const lines = []
  if (value.baseline === BASELINE_NONE) {
    lines.push('调度中心对账：无基准可对账——账本里没有可用的派发单，缺口无法计算。')
  } else if (value.progress.complete) {
    lines.push(`调度中心对账：共 ${value.progress.total} 个任务，全部完成（有记录且有验收结论），无缺口。`)
  } else {
    lines.push(
      `调度中心对账：共 ${value.progress.total} 个任务，已验收 ${value.progress.accepted} 个（有记录且有验收结论），有缺口 ${value.progress.gapCount} 个。`,
    )
  }

  const baselineLabel =
    value.baseline === BASELINE_RUN ? '本轮派发单' : value.baseline === BASELINE_TOP ? '账本顶层最近派发单' : '无'
  lines.push(`- 基准：${baselineLabel}${value.planPath ? `（${value.planPath}）` : ''}`)
  lines.push(`- 本轮目录：${value.runDir ?? '（不存在）'}`)

  const backup = value.ledger.backup
  const backupText = backup.exists ? `存在（${backup.count} 个，最近 ${backup.latest}）` : '不存在'
  lines.push(
    `- 账本：${value.ledger.fileCount} 个文件，共 ${value.ledger.totalBytes} 字节（${value.ledger.runs} 个轮次目录）；备份：${backupText}`,
  )

  const { dispatchedNotRecorded, recordedNotAccepted, neverDispatched } = value.gaps
  if (dispatchedNotRecorded.length > 0) {
    lines.push('', '派了但没记录：')
    for (const item of dispatchedNotRecorded) {
      lines.push(`- ${item.taskId}：${item.goal || '（未写目标）'}`)
    }
  }
  if (recordedNotAccepted.length > 0) {
    lines.push('', '记了没验收：')
    for (const item of recordedNotAccepted) {
      lines.push(`- ${item.taskId}：${item.reason}（记录：${item.record}）`)
    }
  }
  if (value.gaps.neverDispatchedAvailable) {
    if (neverDispatched.length > 0) {
      lines.push('', '单里有但从没派发：')
      for (const item of neverDispatched) {
        lines.push(`- ${item.taskId}：${item.goal || '（未写目标）'}`)
      }
    }
  } else {
    lines.push('', '单里有但从没派发：判据不可用（派发单没有派发标记，不做猜测）')
  }

  if (value.notes.length > 0) {
    lines.push('')
    for (const note of value.notes) lines.push(`说明：${note}`)
  }
  if (value.warnings.length > 0) {
    lines.push('')
    for (const warning of value.warnings) lines.push(`警告：${warning}`)
  }

  return lines.join('\n')
}
