import { access, mkdir, readFile, readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'

import { writeAtomic } from './ledger.js'

/**
 * 本轮目录（一次「总指挥运行」对应一个目录）。
 *
 * 规则见规格「账本目录」：`<账本根>/runs/<yyyymmdd-hhmm>/`，同一分钟重复运行追加
 * 序号（`-2`、`-3`）不覆盖。当前轮次的目录名记在 `runs/.current-run.json` 里——
 * 派发单校验、记账、对账都必须落到同一条运行上，靠这个指针串起来，而不是各自
 * 按时间重新猜一个目录名。
 *
 * 票 04（落账）与票 05（对账）请复用本文件的 `resolveRunDir`：
 *   const run = await resolveRunDir({ root, now })          // 复用本轮，没有就新开
 *   const run = await startNewRun({ root, now })            // 显式开新一轮
 * 不要在调用方另写一套目录命名规则，否则同一轮会被拆成两个目录、对账会缺账。
 */

export const RUNS_DIRNAME = 'runs'
export const RUN_POINTER_NAME = '.current-run.json'
const RUN_NAME_PATTERN = /^\d{8}-\d{4}(?:-\d+)?$/

function exists(path) {
  return access(path).then(
    () => true,
    () => false,
  )
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    // 指针文件缺失或损坏：当作「还没有本轮」，下一次 resolveRunDir 会新开一轮。
    return null
  }
}

/** 本轮目录名的时间部分：本地时间 yyyymmdd-hhmm。 */
export function formatRunName(now = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}`
  )
}

/**
 * 解析本轮目录，必要时惰性创建。
 *
 * - 默认复用 `runs/.current-run.json` 指向的目录（同一次运行里多个工具要落同一处）。
 *   一轮运行会跨分钟（校验 → 派发 → 逐个任务落账），所以**不按时间自动换目录**：
 *   只有指针不存在/指向的目录已消失/`forceNew:true` 时才新开，否则同一轮的派发单与
 *   记录会被拆进两个目录，对账必然缺账。
 * - 新目录名若已被占用（同一分钟内第 2、3 次运行）追加 `-2`、`-3`，绝不覆盖已有轮次。
 * - 收尾由 `endRun` 清掉指针，下一次 `resolveRunDir` 自然落到新的本轮目录。
 *
 * 返回 `{ root, name, dir, created }`，`root` 是 `runs/` 目录，`dir` 是本轮目录。
 */
export async function resolveRunDir({ root, now = new Date(), forceNew = false } = {}) {
  if (!root) throw new Error('resolveRunDir 需要账本根目录')
  const runsRoot = join(root, RUNS_DIRNAME)
  const pointer = join(runsRoot, RUN_POINTER_NAME)

  let name = ''
  if (!forceNew) {
    const current = await readJson(pointer)
    const candidate = typeof current?.name === 'string' ? current.name.trim() : ''
    // 只认自己写下的目录名，避免指针被改成任意路径。
    if (candidate && RUN_NAME_PATTERN.test(candidate) && (await exists(join(runsRoot, candidate)))) {
      name = candidate
    }
  }

  if (name) {
    return { root: runsRoot, name, dir: join(runsRoot, name), created: false }
  }

  const base = formatRunName(now)
  name = base
  for (let index = 2; await exists(join(runsRoot, name)); index += 1) {
    name = `${base}-${index}`
  }
  const dir = join(runsRoot, name)
  await mkdir(dir, { recursive: true })
  await writeAtomic(pointer, `${JSON.stringify({ name, startedAt: new Date(now).toISOString() }, null, 2)}\n`)
  return { root: runsRoot, name, dir, created: true }
}

/** 显式开新一轮（同一分钟重跑时得到 `-2`）；本轮指针一并指过去。 */
export async function startNewRun(options = {}) {
  return resolveRunDir({ ...options, forceNew: true })
}

/** 轮次目录名排序：先比时间部分，再比同一分钟的第几次运行（1、2、10 按数字比）。 */
function compareRunNames(left, right) {
  const parse = (name) => {
    const match = name.match(/^(\d{8}-\d{4})(?:-(\d+))?$/)
    return { base: match[1], seq: match[2] ? Number(match[2]) : 1 }
  }
  const a = parse(left)
  const b = parse(right)
  if (a.base !== b.base) return a.base < b.base ? -1 : 1
  return a.seq - b.seq
}

/**
 * 只读地找「本轮目录」，给对账（center_status）用。
 *
 * 与 resolveRunDir 共用同一套目录命名与指针规则，但**绝不创建目录、绝不写指针**：
 * 对账必须是字节级只读。指针缺失/损坏/指向的目录已消失时，退一步取 `runs/` 下
 * 最新的一个轮次目录；一个都没有就返回 null（调用方按「本轮目录不存在」处理）。
 *
 * 返回 `{ root, name, dir, created:false, current }` 或 null。
 */
export async function readRunDir({ root } = {}) {
  if (!root) throw new Error('readRunDir 需要账本根目录')
  const runsRoot = join(root, RUNS_DIRNAME)
  const pointer = join(runsRoot, RUN_POINTER_NAME)
  const currentRun = await readJson(pointer)
  const candidate = typeof currentRun?.name === 'string' ? currentRun.name.trim() : ''
  if (candidate && RUN_NAME_PATTERN.test(candidate) && (await exists(join(runsRoot, candidate)))) {
    return { root: runsRoot, name: candidate, dir: join(runsRoot, candidate), created: false, current: true }
  }

  let items
  try {
    items = await readdir(runsRoot, { withFileTypes: true })
  } catch {
    return null
  }
  const names = items
    .filter((item) => item.isDirectory() && RUN_NAME_PATTERN.test(item.name))
    .map((item) => item.name)
    .sort(compareRunNames)
  if (names.length === 0) return null
  const name = names[names.length - 1]
  return { root: runsRoot, name, dir: join(runsRoot, name), created: false, current: false }
}

/**
 * 结束本轮：只清「当前轮」指针，不删任何账本记录。
 * center_record 显式收尾时调用，下次写账时会开新一轮。
 */
export async function endRun({ root } = {}) {
  if (!root) throw new Error('endRun 需要账本根目录')
  const pointer = join(root, RUNS_DIRNAME, RUN_POINTER_NAME)
  // 指针本来就不存在也算收尾成功（重复收尾不应报错）。
  try {
    await unlink(pointer)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  return pointer
}