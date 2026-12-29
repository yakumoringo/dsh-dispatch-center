import { join } from 'node:path'

import {
  collectCapability,
  isSpeedStale,
  renderCapabilityMarkdown,
  renderCommanderMarkdown,
  stationKey,
} from './capability.js'
import { loadDispatchDeps } from './dispatch-deps.js'
import {
  FILE_CAPABILITY,
  FILE_COMMANDER,
  ensureLedgerDir,
  resolveLatchedLedgerRoot,
  writeSnapshot,
  writeWithBackup,
} from './ledger.js'

const PARAMETERS = {
  type: 'object',
  properties: {
    goal: {
      type: 'string',
      description: 'The user goal in their own words. Written verbatim into 总指挥.md.',
    },
    constraints: {
      type: 'string',
      description: 'Constraints the user stated, verbatim. Written verbatim into 总指挥.md.',
    },
    workspace: {
      type: 'string',
      description:
        'Workspace root when DSH_DISPATCH_CENTER_DIR is unset. An explicit workspace takes effect and is reused by subsequent calls in this process that omit it. With no recorded workspace, defaults to the current working directory.',
    },
  },
  required: ['goal'],
  additionalProperties: false,
}

const RESULT_SCHEMA = {
  type: 'object',
  properties: {
    root: { type: 'string' },
    commander: { type: 'string' },
    capability: { type: 'string' },
    backup: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    routes: { type: 'number' },
    stale: { type: 'number' },
    toolGroups: { type: 'array', items: { type: 'string' } },
    sessionModel: {
      oneOf: [
        {
          type: 'object',
          properties: { provider: { type: 'string' }, model: { type: 'string' } },
          additionalProperties: false,
        },
        { type: 'null' },
      ],
    },
    excluded: { type: 'array', items: { type: 'string' } },
    ledgerRootWarning: { type: 'string' },
    warnings: { type: 'array', items: { type: 'string' } },
  },
  required: ['root', 'commander', 'capability', 'backup', 'routes', 'stale', 'toolGroups', 'sessionModel', 'excluded', 'warnings'],
  additionalProperties: true,
}

function countRoutes(store) {
  const pool = Array.isArray(store?.pool) ? store.pool : []
  return pool.filter((station) => station && station.enabled !== false).length
}

function countStale(store, now) {
  const pool = Array.isArray(store?.pool) ? store.pool : []
  return pool.filter(
    (station) =>
      station &&
      station.enabled !== false &&
      isSpeedStale(store?.speed?.[stationKey(station.provider, station.model)], now),
  ).length
}

function renderResult(value) {
  const lines = [
    `账本已刷新：${value.root}`,
    `- 总指挥：${FILE_COMMANDER}`,
    `- 能力清单：${FILE_CAPABILITY}`,
    `- 可用路由：${value.routes} 条（陈旧速度 ${value.stale} 条）`,
    `- 工具分组：${value.toolGroups.length > 0 ? value.toolGroups.join('、') : '未能解析'}`,
    `- 本会话模型：${
      value.sessionModel ? `${value.sessionModel.provider}/${value.sessionModel.model}` : '未确定（候选未剔除）'
    }`,
    `- 旧宪法备份：${value.backup ?? '无（首次创建）'}`,
  ]
  if (value.ledgerRootWarning) lines.push(`- 告警：${value.ledgerRootWarning}`)
  if (value.warnings.length > 0) {
    lines.push(`- 数据告警：${value.warnings.join('；')}`)
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * 建/刷新账本的工具。
 * loadDeps 允许测试注入假数据源，生产走 loadDispatchDeps。
 */
export function createCenterPrepareTool(ctx, settings = {}, loadDeps = loadDispatchDeps) {
  return {
    name: 'center_prepare',
    description:
      '建立或刷新调度中心账本：写入总指挥（目标与约束）与能力清单（可用路由、可见工具分组、调度约束）。' +
      '首次调用创建账本目录；重复调用会保留旧总指挥的时间戳备份。账本目录由 DSH_DISPATCH_CENTER_DIR 覆盖，默认 <workspace>/.dispatch-center。',
    parameters: PARAMETERS,
    output: {
      schema: RESULT_SCHEMA,
      render(_args, value) {
        return renderResult(value)
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const goal = String(args?.goal ?? '').trim()
      if (!goal) throw new Error('center_prepare 需要 goal：用户原话里的目标')
      const constraints = String(args?.constraints ?? '').trim()
      const now = new Date()
      const { root, warning } = resolveLatchedLedgerRoot({ workspace: args?.workspace, envName: settings?.ledgerEnv })

      await ensureLedgerDir(root)
      const commanderPath = join(root, FILE_COMMANDER)
      const { backup } = await writeWithBackup(
        commanderPath,
        renderCommanderMarkdown({ goal, constraints, now }),
        { now },
      )

      const deps = await loadDeps()
      const capability = await collectCapability({ ctx, exec, now, deps })
      const capabilityPath = join(root, FILE_CAPABILITY)
      await writeSnapshot(capabilityPath, renderCapabilityMarkdown(capability))

      return {
        root,
        commander: commanderPath,
        capability: capabilityPath,
        backup,
        routes: countRoutes(capability.store),
        stale: countStale(capability.store, now),
        toolGroups: capability.toolGroups.map((group) => group.label),
        sessionModel: capability.sessionModel,
        excluded: capability.excluded,
        ...(warning ? { ledgerRootWarning: warning } : {}),
        warnings: [...deps.warnings, ...capability.warnings],
      }
    },
  }
}

export { PARAMETERS as CENTER_PREPARE_PARAMETERS }