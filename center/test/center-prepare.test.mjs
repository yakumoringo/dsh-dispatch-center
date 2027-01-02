import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveDispatchTools } from '../../index.js'
import { createCenterPrepareTool } from '../lib/center-prepare.js'
import { FILE_CAPABILITY, FILE_COMMANDER, LEDGER_DIR_ENV, resolveLedgerRoot } from '../lib/ledger.js'

const FRESH_AT = new Date(Date.now() - 60_000).toISOString()
const STALE_AT = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()

const SCHEMAS = [
  { name: 'read' },
  { name: 'grep' },
  { name: 'write' },
  { name: 'edit' },
  { name: 'bash' },
  { name: 'job_kill' },
  { name: 'todo_write' },
  { name: 'skill' },
  { name: 'dispatch_model' },
  { name: 'run_code' },
]

function storeFixture() {
  return {
    pool: [
      { provider: 'deepseek-official', model: 'deepseek-v4', enabled: true },
      { provider: 'kimi', model: 'kimi-k2', enabled: true },
    ],
    pricing: { 'deepseek-official/deepseek-v4': 5, 'kimi/kimi-k2': 3 },
    speed: {
      'deepseek-official/deepseek-v4': { ms: 1234, at: FRESH_AT },
      'kimi/kimi-k2': { ms: 4321, at: STALE_AT },
    },
    throttle: { concurrency: 2, rpm: 30, cooldownMs: 60_000, maxCooldownMs: 900_000 },
    toolAllow: [],
  }
}

function fakeDeps(overrides = {}) {
  return {
    readStore: async () => storeFixture(),
    resolveDispatchTools,
    configurableRoutes: () => [],
    routeOwnerOf: () => ({ owner: 'pool' }),
    warnings: [],
    ...overrides,
  }
}

function makeTool({ deps = fakeDeps(), agent = { model: { current: () => ({ provider: 'kimi', model: 'kimi-k2' }) } } } = {}) {
  const ctx = { tools: { schemas: () => SCHEMAS } }
  return { tool: createCenterPrepareTool(ctx, {}, async () => deps), exec: { agent } }
}

async function tempWorkspace() {
  return mkdtemp(join(tmpdir(), 'dispatch-center-ws-'))
}

test('未调用时账本目录不存在；调用后出现总指挥与能力清单', async () => {
  const workspace = await tempWorkspace()
  const ledger = join(workspace, '.dispatch-center')
  await assert.rejects(stat(ledger), /ENOENT/)

  const { tool, exec } = makeTool({ agent: null })
  const result = await tool.execute({ goal: '把账本建起来', constraints: '只写账本目录', workspace }, exec)

  assert.equal(result.root, ledger)
  assert.equal(await readFile(join(ledger, FILE_COMMANDER), 'utf8').then((text) => text.includes('把账本建起来')), true)
  const capability = await readFile(join(ledger, FILE_CAPABILITY), 'utf8')
  assert.match(capability, /# 能力清单/)
  assert.match(capability, /\| deepseek-official\/deepseek-v4 \| 5 星 \|/)
  assert.match(capability, /1234 ms/)
  assert.match(capability, /4321 ms/)
  assert.match(capability, /陈旧/)
})

test('重复调用不重复建目录或文件，旧总指挥保留时间戳备份', async () => {
  const workspace = await tempWorkspace()
  const { tool, exec } = makeTool()
  const ledger = join(workspace, '.dispatch-center')

  await tool.execute({ goal: '第一版目标', constraints: '第一版约束', workspace }, exec)
  const second = await tool.execute({ goal: '第二版目标', constraints: '第二版约束', workspace }, exec)

  assert.ok(second.backup)
  assert.match(second.backup, /\.bak-\d{8}-\d{6}(-\d+)?$/)
  assert.equal(await readFile(second.backup, 'utf8').then((text) => text.includes('第一版目标')), true)

  const names = await readdir(ledger)
  assert.deepEqual(names.filter((name) => !name.includes('.bak-')).sort(), [FILE_CAPABILITY, FILE_COMMANDER].sort())
  assert.equal(names.filter((name) => name.includes('.bak-')).length, 1)
  assert.equal((await stat(ledger)).isDirectory(), true)
})

test('目标与约束原样写进总指挥，工具分组来自实际解析', async () => {
  const workspace = await tempWorkspace()
  const { tool, exec } = makeTool()
  const result = await tool.execute(
    { goal: '用原话：先做实况切片', constraints: '不要动 profile；不要装依赖', workspace },
    exec,
  )

  const commander = await readFile(join(result.root, FILE_COMMANDER), 'utf8')
  assert.match(commander, /用原话：先做实况切片/)
  assert.match(commander, /不要动 profile；不要装依赖/)

  const capability = await readFile(join(result.root, FILE_CAPABILITY), 'utf8')
  assert.match(capability, /### read 组\nread、grep/)
  assert.match(capability, /### write 组\nwrite、edit、bash、job_kill/)
  assert.match(capability, /### 其它\ntodo_write、skill/)
  assert.doesNotMatch(capability, /dispatch_model/)
  assert.doesNotMatch(capability, /run_code/)

  assert.match(capability, /中心自身并发上限[：:]\s*2/)
  assert.match(capability, /站点限流并发[：:]\s*2/)
  assert.match(capability, /每分钟请求数[：:]\s*30/)
  assert.match(capability, /429 冷却时长[：:]\s*60000 ms/)
  assert.match(capability, /插件自有路由不计入号池限流/)

  assert.deepEqual(result.sessionModel, { provider: 'kimi', model: 'kimi-k2' })
  assert.deepEqual(result.excluded, ['kimi/kimi-k2'])
  assert.doesNotMatch(capability, /\| kimi\/kimi-k2 \|/)
  assert.match(capability, /本会话模型不参与派发：kimi\/kimi-k2/)
})

test('环境变量改根后默认位置不被写', async (t) => {
  const workspace = await tempWorkspace()
  const custom = await mkdtemp(join(tmpdir(), 'dispatch-center-custom-'))
  const previous = process.env[LEDGER_DIR_ENV]
  process.env[LEDGER_DIR_ENV] = custom
  t.after(() => {
    if (previous === undefined) delete process.env[LEDGER_DIR_ENV]
    else process.env[LEDGER_DIR_ENV] = previous
  })

  assert.equal(resolveLedgerRoot({ workspace }), custom)

  const { tool, exec } = makeTool()
  const result = await tool.execute({ goal: '改根验证', workspace }, exec)

  assert.equal(result.root, custom)
  assert.equal((await stat(join(custom, FILE_COMMANDER))).isFile(), true)
  await assert.rejects(stat(join(workspace, '.dispatch-center')), /ENOENT/)
})

test('缺少目标时拒绝执行且不创建账本目录', async () => {
  const workspace = await tempWorkspace()
  const { tool, exec } = makeTool()

  await assert.rejects(tool.execute({ constraints: '只有约束', workspace }, exec), /需要 goal/)
  await assert.rejects(stat(join(workspace, '.dispatch-center')), /ENOENT/)
})

test('号池读取失败时降级写明原因，工具不抛', async () => {
  const workspace = await tempWorkspace()
  const { tool, exec } = makeTool({
    deps: fakeDeps({ readStore: async () => { throw new Error('store 损坏') } }),
    agent: null,
  })

  const result = await tool.execute({ goal: '降级验证', workspace }, exec)
  const capability = await readFile(join(result.root, FILE_CAPABILITY), 'utf8')

  assert.match(capability, /速度\/星级数据不可用：store 损坏/)
  assert.match(capability, /未能确定本会话模型，候选未剔除/)
  assert.ok(result.warnings.some((item) => item.includes('号池数据读取失败')))
})

test('route counts and the capability list come from the normalized pool', async () => {
  const workspace = await tempWorkspace()
  try {
    const { tool, exec } = makeTool({
      deps: fakeDeps({
        readStore: async () => ({
          ...storeFixture(),
          pool: [
            { provider: ' kimi ', model: ' kimi-k2 ', enabled: true },
            { provider: 'deepseek-official', model: 'deepseek-v4', enabled: true },
            { enabled: true },
            { provider: '', model: 'broken' },
            { provider: 'deepseek-official', model: 'deepseek-v4', enabled: true },
          ],
        }),
      }),
    })
    const result = await tool.execute({ goal: '规范化验证', workspace }, exec)
    assert.equal(result.routes, 2, 'duplicates and malformed rows must not be counted')
    assert.deepEqual(result.excluded, ['kimi/kimi-k2'])
    const capability = await readFile(join(result.root, FILE_CAPABILITY), 'utf8')
    assert.ok(!capability.includes('undefined/undefined'), capability)
    assert.ok(!capability.includes('/broken'))
    assert.match(capability, /本会话模型不参与派发：kimi\/kimi-k2/)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})