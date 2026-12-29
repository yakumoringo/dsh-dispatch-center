import { access, mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'

/** 账本根目录的覆盖环境变量；未设置时用工作区下的隐藏目录。 */
export const LEDGER_DIR_ENV = 'DSH_DISPATCH_CENTER_DIR'
export const DEFAULT_LEDGER_DIRNAME = '.dispatch-center'

/** 账本顶层三份固定文件：宪法、能力清单与最近一轮的派发单。 */
export const FILE_COMMANDER = '总指挥.md'
export const FILE_CAPABILITY = '能力清单.md'
export const FILE_PLAN = '派发单.md'

function exists(path) {
  return access(path).then(
    () => true,
    () => false,
  )
}

function ledgerEnvOverride(env, envName) {
  const value = env?.[envName]
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 解析账本根目录。
 * 环境变量优先（相对路径按当前工作目录解析），否则 `<工作区>/.dispatch-center`。
 * 只做路径计算，不创建目录——账本目录必须惰性创建。
 */
export function resolveLedgerRoot({ workspace, env = process.env, envName = LEDGER_DIR_ENV } = {}) {
  const custom = ledgerEnvOverride(env, envName)
  if (custom) return resolve(custom)
  return join(workspace || process.cwd(), DEFAULT_LEDGER_DIRNAME)
}

let latchedLedgerRoot = null

/** 四个 center 工具共用的入口；只有显式 workspace 会更新进程内记录。 */
export function resolveLatchedLedgerRoot({ workspace, env = process.env, envName = LEDGER_DIR_ENV } = {}) {
  const custom = ledgerEnvOverride(env, envName)
  if (custom) return { root: resolve(custom), source: 'env', warning: null }

  if (workspace) {
    const root = resolveLedgerRoot({ workspace: resolve(String(workspace)), env: null })
    const previousRoot = latchedLedgerRoot
    latchedLedgerRoot = root
    const warning = previousRoot && previousRoot !== root
      ? `本轮账本根原为 ${previousRoot}；本次显式传入的 workspace 已生效，账本根切换为 ${root}。`
      : null
    return { root, source: 'workspace', warning }
  }

  if (latchedLedgerRoot) return { root: latchedLedgerRoot, source: 'latch', warning: null }
  return { root: resolveLedgerRoot({ env: null }), source: 'cwd', warning: null }
}

/** 清除进程内账本根记录（测试隔离用）。 */
export function resetLedgerRootLatch() {
  latchedLedgerRoot = null
}

/** 本地时间戳，用于备份文件名：YYYYMMDD-HHmmss。 */
export function formatStamp(now = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  )
}

/** 惰性创建账本目录；已存在时是空操作。 */
export async function ensureLedgerDir(root) {
  await mkdir(root, { recursive: true })
  return root
}

/**
 * 把已存在的文件改名成 `.bak-<时间戳>`，返回备份路径。
 * 同一秒内重复重写时追加 `-2`、`-3`，避免覆盖更早的备份。
 */
export async function backupExisting(file, { now = new Date() } = {}) {
  if (!(await exists(file))) return null
  const base = `${file}.bak-${formatStamp(now)}`
  let candidate = base
  for (let index = 2; await exists(candidate); index += 1) {
    candidate = `${base}-${index}`
  }
  await rename(file, candidate)
  return candidate
}

/**
 * 写账本文件：先备份旧版本，再整体写入新内容。
 * 返回 `{ backup }`，backup 为 null 表示首次创建。
 */
export async function writeWithBackup(file, content, { now = new Date() } = {}) {
  await mkdir(dirname(file), { recursive: true })
  const backup = await backupExisting(file, { now })
  await writeFile(file, content, 'utf8')
  return { backup }
}

/** 能力清单是快照，直接覆盖，不保留历史备份。 */
export async function writeSnapshot(file, content) {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, content, 'utf8')
  return file
}

/**
 * 原子写：先写同目录临时文件再改名，避免进程中断留下半截文件。
 * 用于调度中心的运行状态（本轮目录、校验轮次），这类文件丢了会直接影响对账。
 * 不加备份——状态文件每轮都会被完整重写，历史由文件自身字段承载。
 */
export async function writeAtomic(file, content) {
  await mkdir(dirname(file), { recursive: true })
  const temporary = `${file}.tmp-${randomUUID()}`
  await writeFile(temporary, content, 'utf8')
  await rename(temporary, file)
  return file
}