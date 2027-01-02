import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { FILE_PLAN, resolveLatchedLedgerRoot, writeAtomic } from './ledger.js'
import { isPlainObject } from './plan.js'
import { endRun, resolveRunDir } from './run-dir.js'

/**
 * center_record：把一个任务这一趟真正发生的事写进本轮账本。
 *
 * 一轮运行对应 `runs/<yyyymmdd-hhmm>/` 一个目录（复用 run-dir.js）。目录里：
 * - `<任务标识>-记录.md`（同一任务再次记录时是 `<任务标识>-记录-2.md`，只增不改）
 * - `_plan.md`：整轮派发单摘要 + 总体结论（与 center_validate 写的 `派发单.md` 并列）
 * - `全文/<任务标识>-全文.md`：只有某个正文块超过 8000 字时才写，记录里留截断位置与路径
 *
 * 记账不碰派发、不改别的任务记录：唯一共享的写入是 `_plan.md`，它本身就是整轮汇总。
 */

/** 单个正文块（派发单摘录 / 请求参数 / 完整回复）的截断阈值，与会话提示口径一致。 */
export const RECORD_BODY_LIMIT = 8000

/** 本轮目录下的整轮摘要文件。 */
export const RECORD_SUMMARY_FILE = '_plan.md'

/** 被截断正文的全文另存目录。 */
export const RECORD_FULL_DIRNAME = '全文'

const RECORD_SUFFIX = '-记录'

const PARAMETERS = {
  type: 'object',
  properties: {
    task_id: {
      type: 'string',
      description: '派发单里的任务标识（如 T1）。记录文件名以它开头。',
    },
    request: {
      oneOf: [{ type: 'object' }, { type: 'string' }],
      description: '实际发给路由的请求参数，原样落账；对象会按 JSON 渲染。',
    },
    reply: {
      type: 'string',
      description: '路由返回的完整回复正文。超过 8000 字时截断并另存全文。',
    },
    usage: {
      oneOf: [{ type: 'object' }, { type: 'string' }, { type: 'null' }],
      description: '本次调用的 usage 原值（输入/输出 token 等），对象会按 JSON 渲染。',
    },
    elapsed_ms: {
      type: 'number',
      description: '从发请求到收到回复的耗时，单位毫秒。',
    },
    finish_reason: {
      type: 'string',
      description: '模型返回的结束原因（如 stop、length、tool_calls）。',
    },
    tools_used: {
      type: 'array',
      items: { type: 'string' },
      description: '本轮实际允许并调用到的工具，写进「模型做了」那一栏。',
    },
    tools_missing: {
      type: 'array',
      items: { type: 'string' },
      description: '请求了但本会话看不见、没给到执行者的工具，写进「工具没给到」那一栏。',
    },
    acceptance: {
      type: 'string',
      description: '验收结论。通过写「通过：…」；未通过就明确写「未通过：…」，不要只写通过。',
    },
    overall_conclusion: {
      type: 'string',
      description: '可选：显式给整轮总体结论，优先级最高；给了就立刻写进 _plan.md。',
    },
    final: {
      type: 'boolean',
      description: '可选：显式结束本轮。没有 overall_conclusion 时按已记录任务自动汇总；记录和 _plan.md 均写成功后关闭本轮。',
    },
    workspace: {
      type: 'string',
      description: '未设账本根环境变量时，显式 workspace 生效并供本进程后续省略 workspace 的调用沿用；没有记录时才用当前工作目录。',
    },
  },
  required: [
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
  additionalProperties: false,
}

const TRUNCATION_SCHEMA = {
  type: 'object',
  properties: {
    field: { type: 'string' },
    limit: { type: 'number' },
    total: { type: 'number' },
    path: { type: 'string' },
  },
  required: ['field', 'limit', 'total', 'path'],
  additionalProperties: false,
}

const RESULT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    taskId: { type: 'string' },
    runDir: { type: 'string' },
    record: { type: 'string' },
    fullText: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    planSummary: { type: 'string' },
    overallConclusion: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    verdict: { type: 'string', enum: ['pass', 'fail', 'unknown'] },
    tasksRecorded: { type: 'number' },
    tasksTotal: { type: 'number' },
    truncated: { type: 'boolean' },
    truncations: { type: 'array', items: TRUNCATION_SCHEMA },
    toolsUsed: { type: 'array', items: { type: 'string' } },
    toolsMissing: { type: 'array', items: { type: 'string' } },
    warnings: { type: 'array', items: { type: 'string' } },
  },
  required: [
    'ok',
    'taskId',
    'runDir',
    'record',
    'fullText',
    'planSummary',
    'overallConclusion',
    'verdict',
    'tasksRecorded',
    'tasksTotal',
    'truncated',
    'truncations',
    'toolsUsed',
    'toolsMissing',
    'warnings',
  ],
  additionalProperties: true,
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function oneLine(value, limit = 120) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

function uniqueStrings(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const result = []
  for (const item of value) {
    const text = String(item ?? '').trim()
    if (!text || seen.has(text)) continue
    seen.add(text)
    result.push(text)
  }
  return result
}

/** 任务标识安全化：只影响文件名，记录正文仍用原始标识。 */
export function safeTaskId(taskId) {
  const cleaned = String(taskId ?? '')
    .trim()
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim()
  return cleaned || 'task'
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 第 1 次记录是 `T1-记录.md`，重记同一任务是 `T1-记录-2.md`。 */
export function recordFileName(taskId, attempt = 1) {
  const base = `${safeTaskId(taskId)}${RECORD_SUFFIX}`
  return attempt <= 1 ? `${base}.md` : `${base}-${attempt}.md`
}

/** 全文文件名与记录同序号：`T1-全文.md`、`T1-全文-2.md`。 */
export function fullTextFileName(taskId, attempt = 1) {
  const base = `${safeTaskId(taskId)}-全文`
  return attempt <= 1 ? `${base}.md` : `${base}-${attempt}.md`
}

/**
 * 列出某个任务在本轮目录里的记录（按序号升序）。
 * 票 05 对账依赖这个命名规则：`<任务标识>-记录[-序号].md`。
 */
export async function listTaskRecordFiles(runDir, taskId) {
  let names
  try {
    names = await readdir(runDir)
  } catch {
    return []
  }
  const pattern = new RegExp(`^${escapeRegExp(safeTaskId(taskId))}${RECORD_SUFFIX}(?:-(\\d+))?\\.md$`)
  return names
    .map((name) => {
      const match = name.match(pattern)
      if (!match) return null
      return {
        name,
        path: join(runDir, name),
        attempt: match[1] ? Number(match[1]) : 1,
      }
    })
    .filter(Boolean)
    .sort((left, right) => left.attempt - right.attempt)
}

function toText(value) {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

/** 按 Unicode 字符计数（不是 UTF-16 码元），避免把中文按字节算错。 */
function truncateText(value, limit = RECORD_BODY_LIMIT) {
  const chars = Array.from(String(value ?? ''))
  if (chars.length <= limit) return { text: chars.join(''), truncated: false, total: chars.length }
  return { text: chars.slice(0, limit).join(''), truncated: true, total: chars.length }
}

/** 围栏长度按正文里最长的连续反引号决定，防止正文提前闭合围栏。 */
function fenced(text, language = '') {
  const body = String(text ?? '')
  const runs = body.match(/`+/g) ?? []
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0)
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return `${fence}${language}\n${body}\n${fence}`
}

// One vocabulary for both the label and the fallback, checked fail → unknown →
// pass so the two paths can never drift apart. The unknown pattern runs before
// the pass pattern: "是否通过" must not read as a pass. Fail covers a negation
// ("未/没/不/无法/没能", optionally 能/曾/完全/获/顺利) directly before the result
// word, so 没通过, 没有完成, 未能成功, 未能达标, 未完全完成 and 不完全通过 all fail.
const FAIL_VERDICT = /(?:未|没(?:有)?|不|无法|没能)(?:能|曾|完全|全部|基本|均已|已|获|顺利)?(?:通过|完成|达标|达成|成功|合格|及格|满足|符合)|失败/
const UNKNOWN_VERDICT = /部分通过|部分完成|待复核|待判定|待定|是否通过|通过与否|完成度|通过率|成功率|完成率/
const PASS_VERDICT = /通过|成功|达标|完成/
// A label is authoritative only when the whole label is a verdict phrase
// (optional negation/degree + result word + optional 验收/检查/测试); noun labels
// like "通过标准" or "完成情况" are descriptive and their bodies are judged.
const VERDICT_LABEL = new RegExp(
  `^(?:未|没(?:有)?|不|无法|没能)?(?:能|曾|完全|获|顺利|全部|均已|已|基本)?(?:通过|完成|达标|达成|成功|合格|及格|满足|符合)(?:验收|检查|测试)?$|^(?:未|没(?:有)?|不|无法|没能)?失败$`,
)
// Explicit partial/uncertain conclusions are verdict labels too; metric nouns
// such as 完成度/通过率 stay descriptive and defer to the body.
const UNKNOWN_VERDICT_LABEL = /^(?:部分通过|部分完成|待复核|待判定|待定|是否通过|通过与否待定?)$/

function verdictOf(value) {
  const text = textOf(value)
  if (text === '') return 'unknown'
  // The documented format starts with the conclusion label (`通过：…` /
  // `未通过：…`). A verdict-shaped label is authoritative, so an explanation
  // after it cannot overturn the verdict. Every other label is descriptive: its
  // body after the first colon is judged on its own, so positive words inside
  // labels such as "通过标准" cannot count as a verdict.
  const labelMatch = text.match(/^([^:：\n]{1,12})[:：]([\s\S]*)$/)
  const label = labelMatch === null ? '' : labelMatch[1].trim()
  const authoritative = label !== '' && (VERDICT_LABEL.test(label) || UNKNOWN_VERDICT_LABEL.test(label))
  const sources = authoritative ? [label, text] : [labelMatch === null ? text : labelMatch[2]]
  for (const source of sources) {
    if (FAIL_VERDICT.test(source)) return 'fail'
    if (UNKNOWN_VERDICT.test(source)) return 'unknown'
    if (PASS_VERDICT.test(source)) return 'pass'
  }
  return 'unknown'
}

function verdictLabel(verdict) {
  if (verdict === 'pass') return '通过'
  if (verdict === 'fail') return '未通过'
  return '待判定'
}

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

function escapeCell(value) {
  return String(value ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .trim()
}

function toolsCell(names) {
  if (!Array.isArray(names) || names.length === 0) return '（无）'
  return names.map((name) => `\`${String(name).replace(/`/g, '\\`')}\``).join('、')
}

/**
 * 从 `派发单.md` 末尾的「派发单原文（JSON）」围栏里取回原文。
 * center_validate 用 renderDispatchPlan 落盘，这里只认它写下的同一种结构；
 * 取不到就返回空串，记录仍会写，但会明确告警「本轮派发单不可用」。
 */
export function extractPlanRaw(markdown) {
  const heading = '## 派发单原文（JSON）'
  const lines = String(markdown ?? '').split(/\r?\n/)
  // The heading must stand on its own line, and the rendered plan is always
  // the last such heading: a task's goal/context may quote an earlier example
  // of this section, and the raw JSON may mention the heading inside a string.
  let headingAt = -1
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].trim() === heading) headingAt = index
  }
  if (headingAt < 0) return ''
  let start = -1
  let fence = ''
  for (let index = headingAt + 1; index < lines.length; index += 1) {
    const match = lines[index].match(/^\s*(`{3,})json\s*$/)
    if (match) {
      start = index + 1
      fence = match[1]
      break
    }
  }
  if (start < 0) return ''
  for (let index = start; index < lines.length; index += 1) {
    if (lines[index].trim() === fence) return lines.slice(start, index).join('\n')
  }
  return ''
}

async function readPlan(runDir) {
  const path = join(runDir, FILE_PLAN)
  let markdown
  try {
    markdown = await readFile(path, 'utf8')
  } catch {
    return { path, plan: null, raw: '', error: '本轮还没有派发单.md（先调用 center_validate）' }
  }
  const raw = extractPlanRaw(markdown)
  if (!raw) return { path, plan: null, raw: '', error: '派发单.md 里找不到「派发单原文（JSON）」围栏' }
  try {
    return { path, plan: JSON.parse(raw), raw, error: null }
  } catch (error) {
    return { path, plan: null, raw, error: `派发单.md 里的原文 JSON 解析失败：${error?.message || error}` }
  }
}

function planTasks(plan) {
  return Array.isArray(plan?.tasks) ? plan.tasks.filter(isPlainObject) : []
}

function findTask(plan, taskId) {
  return planTasks(plan).find((item) => textOf(item.id) === taskId) ?? null
}

async function writeNewFile(file, content) {
  await mkdir(dirname(file), { recursive: true })
  // wx：文件已存在就失败而不是覆盖——「记录只增不改」在写盘层再兜一道。
  await writeFile(file, content, { encoding: 'utf8', flag: 'wx' })
}

function buildRecordContent({
  taskId,
  attempt,
  now,
  runName,
  preparedFields,
  fullPath,
  verdict,
  acceptance,
  usageText,
  elapsedMs,
  finishReason,
  toolsUsed,
  toolsMissing,
}) {
  const lines = [
    `# ${taskId} — 任务记录`,
    '',
    `- 轮次：${runName}`,
    `- 记录时间：${new Date(now).toISOString()}`,
    `- 记录序号：${attempt}`,
    `- 任务标识：${taskId}`,
    `- 全文另存：${fullPath ?? '无（未截断）'}`,
    '',
  ]

  for (const field of preparedFields) {
    lines.push(`## ${field.title}`, '')
    if (field.truncated) {
      if (field.json) {
        lines.push(fenced(field.text, 'json'))
      } else {
        lines.push(field.text || '（空回复）')
      }
      lines.push(
        '',
        `> 截断位置：第 ${RECORD_BODY_LIMIT + 1} 字（原长 ${field.total} 字，保留前 ${RECORD_BODY_LIMIT} 字）`,
        `> 全文另存：${fullPath}`,
        '',
      )
    } else if (field.json) {
      lines.push(fenced(field.text || 'null', 'json'), '')
    } else {
      lines.push(field.text || '（空回复）', '')
    }
  }

  lines.push(
    '## 验收结论',
    '',
    `**判定：${verdictLabel(verdict)}**`,
    '',
    acceptance,
    '',
    '## 用量与耗时',
    '',
    `- 耗时（elapsed_ms）：${elapsedMs} ms`,
    `- 结束原因（finish_reason）：${finishReason}`,
    '',
    '### usage',
    '',
    fenced(usageText || 'null'),
    '',
    '## 工具使用',
    '',
    '| 实际用到的工具（模型做了） | 请求了但缺失的工具（工具没给到） |',
    '| --- | --- |',
    `| ${toolsCell(toolsUsed)} | ${toolsCell(toolsMissing)} |`,
    '',
  )
  return lines.join('\n')
}

function buildFullContent({
  taskId,
  now,
  recordPath,
  preparedFields,
  verdict,
  acceptance,
  usageText,
  elapsedMs,
  finishReason,
  toolsUsed,
  toolsMissing,
}) {
  const lines = [
    `# ${taskId} — 全文`,
    '',
    `- 记录文件：${recordPath}`,
    `- 生成时间：${new Date(now).toISOString()}`,
    `- 截断阈值：${RECORD_BODY_LIMIT} 字`,
    '',
  ]
  for (const field of preparedFields) {
    lines.push(`## ${field.title}`, '')
    if (field.json) lines.push(fenced(field.full, 'json'), '')
    else lines.push(field.full || '（空回复）', '')
  }
  lines.push(
    '## 验收结论',
    '',
    `**判定：${verdictLabel(verdict)}**`,
    '',
    acceptance,
    '',
    '## 用量与耗时',
    '',
    `- 耗时（elapsed_ms）：${elapsedMs} ms`,
    `- 结束原因（finish_reason）：${finishReason}`,
    '',
    '### usage',
    '',
    fenced(usageText || 'null'),
    '',
    '## 工具使用',
    '',
    '| 实际用到的工具（模型做了） | 请求了但缺失的工具（工具没给到） |',
    '| --- | --- |',
    `| ${toolsCell(toolsUsed)} | ${toolsCell(toolsMissing)} |`,
    '',
  )
  return lines.join('\n')
}

/**
 * 读一条记录的验收结论。对账（center_status）与整轮汇总共用这一份解析，
 * 避免账本里出现两套「怎么算验收过了」的口径。
 */
export async function readRecordMeta(file) {
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return { verdict: 'unknown', acceptance: '' }
  }
  const heading = '## 验收结论'
  // 完整回复里也可能出现同名标题，取「标题 + 判定」的最后一个组合，避免误读成验收段。
  const marker = '\n## 验收结论\n\n**判定：'
  const markerAt = text.lastIndexOf(marker)
  const at = markerAt >= 0 ? markerAt + 1 : text.indexOf(heading)
  if (at < 0) return { verdict: 'unknown', acceptance: '' }
  const rest = text.slice(at + heading.length)
  const end = rest.search(/\n## /)
  const body = (end < 0 ? rest : rest.slice(0, end)).trim()
  const match = body.match(/^\*\*判定：(.+?)\*\*\s*\n+([\s\S]*)$/)
  // 匹配不上时整段当验收原文，保证 verdict 照样能判；
  // 但如果整段只剩一行「**判定：X**」，说明压根没写验收原文，acceptance 必须是空。
  if (!match) {
    const onlyMarker = /^\*\*判定：[^*\n]+\*\*$/.test(body)
    return { verdict: verdictOf(body), acceptance: onlyMarker ? '' : body }
  }
  return { verdict: verdictOf(match[1]), acceptance: textOf(match[2]) }
}

/**
 * 总体结论的优先级：
 * 1. 参数 overall_conclusion（显式拍板，最高）；
 * 2. final:true 时按已记录任务自动汇总（即便还有任务没记）；
 * 3. 本轮派发单里的全部任务都至少有一条记录时，最后一条记录自动收口；
 * 4. 否则写「尚未收口」的进度说明，等后续记录再更新。
 */
async function buildOverallConclusion({ tasks, recordsByTask, explicit, final }) {
  const explicitText = textOf(explicit)
  if (explicitText) {
    return { text: explicitText, conclusion: explicitText, complete: true }
  }

  if (tasks.length === 0) {
    if (!final) {
      const text =
        '尚未收口：本轮没有可用的派发单，无法判断最后一条记录。补上派发单后重试，或用 overall_conclusion 显式给总体结论。'
      return { text, conclusion: null, complete: false }
    }
    const text = '总体结论：本轮没有可对账的派发单；单任务记录已按文件保存，供人工复核。'
    return { text, conclusion: text, complete: true }
  }

  const missing = tasks.filter((task) => (recordsByTask.get(textOf(task.id)) ?? []).length === 0)
  const recorded = tasks.length - missing.length
  if (!final && missing.length > 0) {
    const text =
      `尚未收口：已记录 ${recorded}/${tasks.length} 个任务。` +
      '最后一条任务记录写完后自动写入总体结论；也可以用 overall_conclusion 参数显式给。'
    return { text, conclusion: null, complete: false }
  }

  const details = []
  let pass = 0
  let fail = 0
  let unknown = 0
  for (const task of tasks) {
    const id = textOf(task.id)
    const records = recordsByTask.get(id) ?? []
    if (records.length === 0) {
      details.push(`- ${id}：未记录`)
      continue
    }
    const meta = await readRecordMeta(records[records.length - 1].path)
    if (meta.verdict === 'pass') pass += 1
    else if (meta.verdict === 'fail') fail += 1
    else unknown += 1
    details.push(`- ${id}：${verdictLabel(meta.verdict)} — ${oneLine(meta.acceptance) || '（无验收原文）'}`)
  }

  const headline = fail > 0 ? '未通过' : unknown > 0 || missing.length > 0 ? '待复核' : '通过'
  const parts = [
    `总体结论：${headline}（已记录 ${recorded}/${tasks.length} 个任务；通过 ${pass} 个，未通过 ${fail} 个${
      unknown > 0 ? `，待判定 ${unknown} 个` : ''
    }）。`,
  ]
  if (missing.length > 0) {
    parts.push('', `仍有任务未记录：${missing.map((task) => textOf(task.id)).join('、')}。`)
  }
  parts.push('', ...details)
  const text = parts.join('\n')
  return { text, conclusion: text, complete: true }
}

function renderPlanSummary({ run, now, plan, planPath, planError, tasks, overall }) {
  const lines = [
    '# 本轮派发单与总体结论',
    '',
    `- 轮次：${run.name}`,
    `- 更新时间：${new Date(now).toISOString()}`,
    `- 本轮目录：\`${run.dir}\``,
    '',
    '## 派发单摘要',
    '',
  ]
  if (!plan) {
    lines.push(
      `- 派发单：不可用${planError ? `（${planError}）` : ''}`,
      '',
      '> 记录仍已写入；补齐 `派发单.md` 后重新记账即可更新本摘要。',
      '',
    )
  } else {
    lines.push(
      `- 派发单原文：\`${planPath}\``,
      `- 任务数：${tasks.length}`,
      '',
      '| 任务 | 目标 | 路由 | 工具 | 依赖 |',
      '| --- | --- | --- | --- | --- |',
    )
    for (const task of tasks) {
      lines.push(
        `| ${escapeCell(textOf(task.id))} | ${escapeCell(textOf(task.goal))} | ${escapeCell(routeText(task.route))} | ` +
          `${escapeCell(toolsText(task.tools))} | ${escapeCell(dependenciesText(task.depends_on))} |`,
      )
    }
    lines.push('')
  }
  lines.push('## 总体结论', '', overall.text, '')
  return lines.join('\n')
}

function renderResult(value) {
  const lines = [
    `记录已写入：${value.record}`,
    `- 本轮目录：${value.runDir}`,
    `- 任务：${value.taskId}（已记录 ${value.tasksRecorded}/${value.tasksTotal}）`,
    `- 验收结论：${value.verdict === 'fail' ? '未通过' : value.verdict === 'pass' ? '通过' : '待判定'}`,
    `- 工具：实际用到 ${value.toolsUsed.length} 个，请求了但缺失 ${value.toolsMissing.length} 个`,
    `- 整轮摘要：${value.planSummary}`,
  ]
  if (value.truncated) {
    lines.push(`- 已截断：${value.truncations.map((item) => `${item.field} ${item.total} 字`).join('；')}`)
    lines.push(`- 全文另存：${value.fullText}`)
  }
  if (value.overallConclusion) lines.push(`- 总体结论：${value.overallConclusion.split('\n')[0]}`)
  if (value.warnings.length > 0) lines.push(`- 告警：${value.warnings.join('；')}`)
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * 建工具。测试直接调用 execute，不启宿主；账本根可用 workspace 或环境变量隔离。
 */
export function createCenterRecordTool(ctx, settings = {}) {
  return {
    name: 'center_record',
    description:
      '把一个任务的这一趟执行写进调度中心账本（本轮 runs/<yyyymmdd-hhmm>/）：' +
      '派发单里该任务原文、实际请求参数、完整回复、usage、elapsed_ms、finish_reason、' +
      'tools_used（模型做了）与 tools_missing（工具没给到）分两栏、验收结论（允许明确写未通过）。' +
      `正文块超过 ${RECORD_BODY_LIMIT} 字时截断，记录里给出截断位置与全文另存路径。` +
      '同时补齐本轮 _plan.md（派发单摘要 + 总体结论）：总体结论优先用 overall_conclusion，' +
      '其次 final:true 自动汇总，否则在最后一条任务记录时自动写入总体结论。' +
      '只有 final:true 才会在记录与 _plan.md 均写成功后关闭本轮。' +
      '记录只增不改：同一任务重复记录写成 -2、-3 序号文件，不覆盖既有记录。',
    parameters: PARAMETERS,
    output: {
      schema: RESULT_SCHEMA,
      render(_args, value) {
        return renderResult(value)
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const taskId = textOf(args?.task_id)
      if (!taskId) throw new Error('center_record 需要 task_id：派发单里的任务标识')

      const acceptance = textOf(args?.acceptance)
      if (!acceptance) {
        throw new Error('center_record 需要 acceptance：验收结论；未通过也必须明确写「未通过：…」')
      }

      const finishReason = textOf(args?.finish_reason)
      if (!finishReason) throw new Error('center_record 需要 finish_reason：模型返回的结束原因')

      const elapsedMs = Number(args?.elapsed_ms)
      if (!Number.isFinite(elapsedMs) || elapsedMs < 0) {
        throw new Error('center_record 需要 elapsed_ms：非负毫秒数')
      }

      if (args?.request === undefined || args?.request === null) {
        throw new Error('center_record 需要 request：实际发给路由的请求参数')
      }

      const reply = typeof args?.reply === 'string' ? args.reply : ''
      const toolsUsed = uniqueStrings(args?.tools_used)
      const toolsMissing = uniqueStrings(args?.tools_missing)
      const warnings = []
      const overlap = toolsUsed.filter((name) => toolsMissing.includes(name))
      if (overlap.length > 0) {
        warnings.push(`工具同时出现在「实际用到」与「缺失」两栏，已按原值保留，请人工复核：${overlap.join('、')}`)
      }

      const now = new Date()
      const { root, warning } = resolveLatchedLedgerRoot({ workspace: args?.workspace, envName: settings?.ledgerEnv })
      if (warning) warnings.push(warning)
      const run = await resolveRunDir({ root, now })

      const planInfo = await readPlan(run.dir)
      if (planInfo.error) warnings.push(planInfo.error)
      const plan = planInfo.plan
      const tasks = planTasks(plan)
      const planTask = findTask(plan, taskId)
      if (!planTask && planInfo.error === null) {
        warnings.push(`派发单里没有任务 ${taskId}；记录已写，请核对任务标识`)
      }

      const planTaskText = planTask
        ? JSON.stringify(planTask, null, 2)
        : `（未找到本轮派发单中的任务 ${taskId}${planInfo.error ? `：${planInfo.error}` : ''}）`
      const requestText = toText(args.request)
      const usageText = toText(args.usage)
      const acceptanceVerdict = verdictOf(acceptance)

      const preparedFields = [
        { key: 'plan_task', title: '派发单原文（该任务）', json: true, full: planTaskText },
        { key: 'request', title: '请求参数', json: true, full: requestText },
        { key: 'reply', title: '完整回复', json: false, full: reply },
      ].map((field) => {
        const shortened = truncateText(field.full)
        return { ...field, ...shortened }
      })

      const existing = await listTaskRecordFiles(run.dir, taskId)
      const startAttempt = existing.reduce((max, item) => Math.max(max, item.attempt), 0) + 1
      let attempt = startAttempt
      let recordPath = ''
      let fullPath = null
      let truncations = []

      for (;;) {
        const candidateRecordPath = join(run.dir, recordFileName(taskId, attempt))
        const candidateFullPath = preparedFields.some((field) => field.truncated)
          ? join(run.dir, RECORD_FULL_DIRNAME, fullTextFileName(taskId, attempt))
          : null
        const candidateTruncations = preparedFields
          .filter((field) => field.truncated)
          .map((field) => ({ field: field.key, limit: RECORD_BODY_LIMIT, total: field.total, path: candidateFullPath }))
        const candidateRecord = buildRecordContent({
          taskId,
          attempt,
          now,
          runName: run.name,
          preparedFields,
          fullPath: candidateFullPath,
          verdict: acceptanceVerdict,
          acceptance,
          usageText,
          elapsedMs,
          finishReason,
          toolsUsed,
          toolsMissing,
        })
        const candidateFull = candidateFullPath
          ? buildFullContent({
              taskId,
              now,
              recordPath: candidateRecordPath,
              preparedFields,
              verdict: acceptanceVerdict,
              acceptance,
              usageText,
              elapsedMs,
              finishReason,
              toolsUsed,
              toolsMissing,
            })
          : ''

        try {
          if (candidateFullPath) await writeNewFile(candidateFullPath, candidateFull)
          await writeNewFile(candidateRecordPath, candidateRecord)
          recordPath = candidateRecordPath
          fullPath = candidateFullPath
          truncations = candidateTruncations
          break
        } catch (error) {
          if (error?.code === 'EEXIST') {
            attempt += 1
            continue
          }
          throw error
        }
      }

      // 先写任务记录，再基于「包含本条的」本轮记录清单算总体结论；_plan.md 可反复更新。
      const recordsByTask = new Map()
      for (const task of tasks) {
        recordsByTask.set(textOf(task.id), await listTaskRecordFiles(run.dir, textOf(task.id)))
      }
      const tasksRecorded = tasks.filter((task) => (recordsByTask.get(textOf(task.id)) ?? []).length > 0).length
      const final = args?.final === true
      const overall = await buildOverallConclusion({
        tasks,
        recordsByTask,
        explicit: args?.overall_conclusion,
        final,
      })
      const planSummary = join(run.dir, RECORD_SUMMARY_FILE)
      let summaryWritten = false
      try {
        await writeAtomic(
          planSummary,
          renderPlanSummary({
            run,
            now,
            plan,
            planPath: planInfo.path,
            planError: planInfo.error,
            tasks,
            overall,
          }),
        )
        summaryWritten = true
      } catch (error) {
        warnings.push(`_plan.md 写入失败：${error?.message || error}`)
      }

      if (final && summaryWritten) {
        try {
          await endRun({ root })
        } catch (error) {
          warnings.push(`本轮指针清理失败：${error?.message || error}`)
        }
      }

      return {
        ok: true,
        taskId,
        runDir: run.dir,
        record: recordPath,
        fullText: fullPath,
        planSummary,
        overallConclusion: overall.conclusion,
        verdict: acceptanceVerdict,
        tasksRecorded,
        tasksTotal: tasks.length,
        truncated: truncations.length > 0,
        truncations,
        toolsUsed,
        toolsMissing,
        warnings,
      }
    },
  }
}

export { PARAMETERS as CENTER_RECORD_PARAMETERS }
