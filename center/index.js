/**
 * dsh-dispatch/center — 「调度中心」会话模式的运行时代码入口（同包子路径）。
 *
 * 预设补丁里的 `dispatch-center-runtime` 行把本文件装进该会话自己的 scope，
 * 因此这里注册的工具天然只对该会话可见，不需要 restrict()。
 *
 * 票 02 起挂载第一个工具 center_prepare：建账（总指挥.md）并刷新能力清单
 * （能力清单.md）。票 03 起挂载 center_validate：校验派发单并落进本轮账本
 * （runs/<yyyymmdd-hhmm>/派发单.md，顶层留一份最近派发单）。票 04 起挂载
 * center_record：把单任务执行写成本轮记录，并补整轮 _plan.md。票 05 起挂载
 * center_status：只读对账（三类缺口 + 本轮进度 + 账本体积）。本工具不写任何
 * 文件；early 加载阶段 tools 服务可能还没就绪，缺能力时只记日志不注册。
 */

import { LEDGER_DIR_ENV } from './lib/ledger.js'
import { createCenterPrepareTool } from './lib/center-prepare.js'
import { createCenterRecordTool } from './lib/center-record.js'
import { createCenterStatusTool } from './lib/center-status.js'
import { createCenterValidateTool } from './lib/center-validate.js'

/** 账本根目录的环境变量名；工具与测试共用这一个名字。 */
export { LEDGER_DIR_ENV }

/** Cordis 运行时标识：预设补丁的 id 与诊断日志按此名归类，包合并后保留不改。 */
export const name = 'dsh-dispatch-center'

/**
 * 读 `ctx.tools` 前必须先声明依赖：Cordis 对未 inject 的服务访问会直接抛
 * `cannot get property "tools" without inject`，而预设子树激活期的这一抛错
 * 会让整个「调度中心」预设被判为 broken，界面上等于不存在。
 * 能力清单也要读 ctx.llm 判断路由归属；不加 inject 会抛 `cannot get property "llm" without inject`。
 */
export const inject = ['llm', 'tools']

function readConfig(config) {
  const ledgerEnv =
    typeof config?.ledgerEnv === 'string' && config.ledgerEnv.trim() !== ''
      ? config.ledgerEnv.trim()
      : LEDGER_DIR_ENV
  return { ledgerEnv }
}

export function apply(ctx, config = {}) {
  const settings = readConfig(config)
  const canRegisterTools = Boolean(ctx?.tools && typeof ctx.tools.register === 'function')

  ctx?.logger?.info?.(
    `dsh-dispatch-center: runtime loaded (tools ${canRegisterTools ? 'ready' : 'unavailable'}, ledger env ${settings.ledgerEnv})`,
  )

  if (!canRegisterTools) return

  ctx.effect(() => ctx.tools.register(createCenterPrepareTool(ctx, settings), '调度中心 · center_prepare'))
  ctx.effect(() => ctx.tools.register(createCenterValidateTool(ctx, settings), '调度中心 · center_validate'))
  ctx.effect(() => ctx.tools.register(createCenterRecordTool(ctx, settings), '调度中心 · center_record'))
  ctx.effect(() => ctx.tools.register(createCenterStatusTool(ctx, settings), '调度中心 · center_status'))
}