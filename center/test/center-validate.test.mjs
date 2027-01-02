import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveDispatchTools } from '../../index.js'
import { createCenterValidateTool } from '../lib/center-validate.js'
import { FILE_CAPABILITY, FILE_PLAN } from '../lib/ledger.js'
import { computePeakParallelism, findDependencyCycle } from '../lib/plan.js'
import { endRun, formatRunName, resolveRunDir, startNewRun } from '../lib/run-dir.js'

const VISIBLE = [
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
      { provider: 'closed', model: 'closed-1', enabled: false },
    ],
    pricing: { 'deepseek-official/deepseek-v4': 5 },
    speed: {},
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

function makeTool({ deps = fakeDeps(), schemas = VISIBLE } = {}) {
  const ctx = { tools: { schemas: () => schemas } }
  const agent = { model: { current: () => ({ provider: 'kimi', model: 'kimi-k2' }) } }
  return { tool: createCenterValidateTool(ctx, {}, async () => deps), exec: { agent } }
}

async function tempWorkspace() {
  return mkdtemp(join(tmpdir(), 'dispatch-center-validate-'))
}

function task(overrides = {}) {
  return {
    id: 'T1',
    goal: '列出插件目录',
    context: '仓库根 plugins/ 下有哪些包',
    route: { provider: 'deepseek-official', model: 'deepseek-v4' },
    tools: 'read',
    acceptance: '回复里给出目录清单',
    output_format: 'Markdown 列表',
    depends_on: [],
    ...overrides,
  }
}

function without(value, ...keys) {
  const copy = { ...value }
  for (const key of keys) delete copy[key]
  return copy
}

function plan(tasks) {
  return { tasks }
}

function codes(result) {
  return result.reasons.map((reason) => reason.code)
}

test('合格派发单被接受，落进本轮账本并留顶层副本', async () => {
  const workspace = await tempWorkspace()
  const { tool, exec } = makeTool()
  const result = await tool.execute({ plan: plan([task()]), workspace }, exec)

  assert.equal(result.ok, true)
  assert.equal(result.next, 'run')
  assert.equal(result.round, 1)
  assert.deepEqual(result.reasons, [])
  assert.match(result.runDir, /[\\/]runs[\\/]\d{8}-\d{4}$/)

  const inRun = await readFile(join(result.runDir, FILE_PLAN), 'utf8')
  assert.match(inRun, /# 派发单/)
  assert.match(inRun, /### T1 — 列出插件目录/)
  assert.match(inRun, /回复里给出目录清单/)
  assert.match(inRun, /"route"/)
  assert.match(inRun, /deepseek-official\/deepseek-v4/)

  const top = await readFile(join(workspace, '.dispatch-center', FILE_PLAN), 'utf8')
  assert.equal(top, inRun)
  assert.deepEqual(result.plan, { path: join(result.runDir, FILE_PLAN), topPath: join(workspace, '.dispatch-center', FILE_PLAN) })

  const files = await readdir(result.runDir)
  assert.ok(files.includes(FILE_PLAN))
})

test('派发单可以按严格 JSON 文本提交，原文原样留档', async () => {
  const workspace = await tempWorkspace()
  const { tool, exec } = makeTool()
  const raw = JSON.stringify(plan([task()]))
  const result = await tool.execute({ plan: raw, workspace }, exec)
  assert.equal(result.ok, true)
  const text = await readFile(result.plan.path, 'utf8')
  // 原文照抄（不重新格式化），对账时才能复现当时提交的字节。
  assert.ok(text.includes(raw))
})

test('七个任务被拒，原因指明超限', async () => {
  const workspace = await tempWorkspace()
  const { tool, exec } = makeTool()
  const tasks = Array.from({ length: 7 }, (_value, index) => task({ id: `T${index + 1}` }))
  const result = await tool.execute({ plan: plan(tasks), workspace }, exec)

  assert.equal(result.ok, false)
  assert.equal(result.next, 'rewrite')
  const exceeded = result.reasons.find((reason) => reason.code === 'task-count-exceeded')
  assert.ok(exceeded)
  assert.match(exceeded.message, /7/)
  assert.match(exceeded.message, /6/)
  assert.equal(result.tasks, 7)
})

test('缺必填字段逐条指明是哪个任务的哪个字段', async () => {
  const workspace = await tempWorkspace()
  const { tool, exec } = makeTool()
  const tasks = [
    without(task({ id: 'T1' }), 'acceptance', 'output_format'),
    without(task({ id: 'T2' }), 'context'),
  ]
  const result = await tool.execute({ plan: plan(tasks), workspace }, exec)

  assert.equal(result.ok, false)
  const missing = result.reasons.filter((reason) => reason.code === 'missing-field')
  assert.deepEqual(
    missing.map((reason) => `${reason.task}.${reason.field}`).sort(),
    ['T1.acceptance', 'T1.output_format', 'T2.context'],
  )
  for (const reason of missing) {
    assert.match(reason.message, new RegExp(reason.task))
    assert.match(reason.message, new RegExp(reason.field))
  }
})

test('空字段也算缺失；route 缺 provider/model 同样按缺失处理', async () => {
  const workspace = await tempWorkspace()
  const { tool, exec } = makeTool()
  const result = await tool.execute(
    {
      plan: plan([
        task({ id: 'T1', goal: '   ' }),
        task({ id: 'T2', route: { provider: 'deepseek-official' } }),
      ]),
      workspace,
    },
    exec,
  )

  const pairs = result.reasons.filter((reason) => reason.code === 'missing-field').map((reason) => `${reason.task}.${reason.field}`)
  assert.ok(pairs.includes('T1.goal'))
  assert.ok(pairs.includes('T2.route'))
})

test('路由不在可用候选里被拒；本会话模型也不能派给自己', async () => {
  const workspace = await tempWorkspace()
  const { tool, exec } = makeTool()

  const unknown = await tool.execute(
    { plan: plan([task({ route: { provider: 'ghost', model: 'nothing' } })]), workspace },
    exec,
  )
  const unknownReason = unknown.reasons.find((reason) => reason.code === 'route-not-available')
  assert.ok(unknownReason)
  assert.match(unknownReason.message, /ghost\/nothing/)
  assert.match(unknownReason.message, /deepseek-official\/deepseek-v4/)

  const disabled = await tool.execute(
    { plan: plan([task({ route: { provider: 'closed', model: 'closed-1' } })]), workspace },
    exec,
  )
  assert.ok(codes(disabled).includes('route-not-available'))

  const self = await tool.execute(
    { plan: plan([task({ route: { provider: 'kimi', model: 'kimi-k2' } })]), workspace },
    exec,
  )
  const selfReason = self.reasons.find((reason) => reason.code === 'route-self')
  assert.ok(selfReason)
  assert.match(selfReason.message, /本会话/)
})

test('工具预设合法但本会话解析不到工具、或显式工具名不可见时被拒', async () => {
  const workspace = await tempWorkspace()

  const base = makeTool()
  const hidden = await base.tool.execute({ plan: plan([task({ tools: ['apply_patch'] })]), workspace }, base.exec)
  const hiddenReason = hidden.reasons.find((reason) => reason.code === 'tools-not-visible')
  assert.ok(hiddenReason, JSON.stringify(hidden.reasons))
  assert.match(hiddenReason.message, /apply_patch/)

  const narrow = makeTool({ schemas: [{ name: 'skill' }] })
  const preset = await narrow.tool.execute({ plan: plan([task({ tools: 'read' })]), workspace }, narrow.exec)
  const presetReason = preset.reasons.find((reason) => reason.code === 'tools-not-visible')
  assert.ok(presetReason, JSON.stringify(preset.reasons))
  assert.match(presetReason.message, /read/)
  assert.match(presetReason.message, /read、grep|read,grep|缺失/)

  const ok = await base.tool.execute({ plan: plan([task({ tools: 'write' })]), workspace }, base.exec)
  assert.equal(ok.ok, true, JSON.stringify(ok.reasons))
})

test('依赖指向不存在的任务被拒', async () => {
  const workspace = await tempWorkspace()
  const { tool, exec } = makeTool()
  const result = await tool.execute(
    { plan: plan([task({ id: 'T1', depends_on: ['T9'] })]), workspace },
    exec,
  )

  const reason = result.reasons.find((item) => item.code === 'depends-on-unknown')
  assert.ok(reason)
  assert.equal(reason.task, 'T1')
  assert.equal(reason.field, 'depends_on')
  assert.match(reason.message, /T9/)
})

test('依赖成环被拒，并指出环上的任务', async () => {
  const workspace = await tempWorkspace()
  const { tool, exec } = makeTool()
  const tasks = [
    task({ id: 'T1', depends_on: ['T2'] }),
    task({ id: 'T2', depends_on: ['T3'] }),
    task({ id: 'T3', depends_on: ['T1'] }),
  ]
  const result = await tool.execute({ plan: plan(tasks), workspace }, exec)

  const reason = result.reasons.find((item) => item.code === 'dependency-cycle')
  assert.ok(reason)
  assert.deepEqual(reason.cycle, ['T1', 'T2', 'T3', 'T1'])
  for (const id of ['T1', 'T2', 'T3']) assert.match(reason.message, new RegExp(id))
})

test('不合格结果是结构化原因清单，可直接回灌模型重写', async () => {
  const workspace = await tempWorkspace()
  const { tool, exec } = makeTool()
  const result = await tool.execute(
    {
      plan: plan([
        without(task({ id: 'T1', depends_on: ['T9'] }), 'acceptance'),
        task({ id: 'T2', tools: ['nope'] }),
      ]),
      workspace,
    },
    exec,
  )

  assert.equal(result.ok, false)
  assert.equal(result.next, 'rewrite')
  assert.equal(result.round, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result)

  for (const reason of result.reasons) {
    assert.equal(typeof reason.code, 'string')
    assert.equal(typeof reason.message, 'string')
    assert.ok(reason.message.length > 0)
    assert.ok('task' in reason)
    assert.ok('field' in reason)
  }
  assert.ok(result.reasons.some((reason) => reason.task === 'T1' && reason.field === 'acceptance'))
  assert.ok(result.reasons.some((reason) => reason.task === 'T2' && reason.field === 'tools'))

  const text = tool.output.render({}, result)[0].text
  assert.match(text, /不合格/)
  assert.match(text, /重写/)
  assert.match(text, /T2/)
})

test('第二次仍不合格时返回交用户拍板的形态，含两轮原因且状态落盘', async () => {
  const workspace = await tempWorkspace()
  const firstTool = makeTool()
  const first = await firstTool.tool.execute(
    { plan: plan(Array.from({ length: 7 }, (_v, i) => task({ id: `T${i + 1}` }))), workspace },
    firstTool.exec,
  )
  assert.equal(first.next, 'rewrite')

  // 换一个新实例模拟重启：轮次必须从账本里读回来。
  const secondTool = makeTool()
  const second = await secondTool.tool.execute(
    { plan: plan([without(task({ id: 'T1' }), 'acceptance')]), workspace },
    secondTool.exec,
  )

  assert.equal(second.ok, false)
  assert.equal(second.round, 2)
  assert.equal(second.next, 'ask-user')
  assert.deepEqual(second.rounds.map((entry) => entry.round), [1, 2])
  assert.deepEqual(second.rounds[0].reasons, first.reasons)
  assert.ok(second.rounds[1].reasons.some((reason) => reason.code === 'missing-field'))

  const state = JSON.parse(await readFile(join(second.runDir, '校验状态.json'), 'utf8'))
  assert.equal(state.attempts.length, 2)

  const text = secondTool.tool.output.render({}, second)[0].text
  assert.match(text, /ask_user_question|用户拍板/)
})

test('校验不派发、不改账本里的既有记录', async () => {
  const workspace = await tempWorkspace()
  const deps = fakeDeps()
  let touchedDispatch = false
  Object.defineProperty(deps, 'dispatchModel', {
    get() {
      touchedDispatch = true
      throw new Error('校验不应触碰派发通路')
    },
  })
  const ctx = { tools: { schemas: () => VISIBLE } }
  const tool = createCenterValidateTool(ctx, {}, async () => deps)
  const exec = { agent: { model: { current: () => ({ provider: 'kimi', model: 'kimi-k2' }) } } }

  const accepted = await tool.execute({ plan: plan([task()]), workspace }, exec)
  assert.equal(accepted.ok, true)

  const record = join(accepted.runDir, 'T1-记录.md')
  await writeFile(record, '既有验收记录\n', 'utf8')
  const capability = join(workspace, '.dispatch-center', FILE_CAPABILITY)
  await writeFile(capability, '既有能力清单\n', 'utf8')
  const planBefore = await readFile(join(accepted.runDir, FILE_PLAN), 'utf8')

  const rejected = await tool.execute({ plan: plan([task({ id: 'T1', route: { provider: 'ghost', model: 'x' } })]), workspace }, exec)
  assert.equal(rejected.ok, false)
  assert.equal(touchedDispatch, false)
  assert.equal(await readFile(record, 'utf8'), '既有验收记录\n')
  assert.equal(await readFile(capability, 'utf8'), '既有能力清单\n')
  assert.equal(await readFile(join(accepted.runDir, FILE_PLAN), 'utf8'), planBefore)

  // 第二次不合格只追加校验状态，不改派发单原文。
  const again = await tool.execute({ plan: plan([task({ id: 'T2', tools: ['nope'] })]), workspace }, exec)
  assert.equal(again.next, 'ask-user')
  assert.equal(await readFile(join(accepted.runDir, FILE_PLAN), 'utf8'), planBefore)
})

test('同一轮再次接受新版派发单时留旧版备份，校验失败不冲掉已接受基准', async () => {
  const workspace = await tempWorkspace()
  const { tool, exec } = makeTool()
  const first = await tool.execute({ plan: plan([task({ goal: '第一版' })]), workspace }, exec)
  assert.equal(first.ok, true)

  const rejected = await tool.execute({ plan: plan([task({ goal: '坏版本', tools: ['nope'] })]), workspace }, exec)
  assert.equal(rejected.ok, false)
  const statePath = join(first.runDir, '校验状态.json')
  const afterReject = JSON.parse(await readFile(statePath, 'utf8'))
  assert.equal(afterReject.accepted.path, first.plan.path)

  const second = await tool.execute({ plan: plan([task({ goal: '第二版' })]), workspace }, exec)
  assert.equal(second.ok, true)
  const files = await readdir(first.runDir)
  assert.ok(files.some((name) => name.startsWith(`${FILE_PLAN}.bak-`)), files.join(','))
  assert.match(await readFile(second.plan.path, 'utf8'), /第二版/)
  assert.match(await readFile(first.plan.topPath, 'utf8'), /第二版/)
})

test('a missing validation state file still backs up an existing plan before replacing it', async () => {
  const workspace = await tempWorkspace()
  const { tool, exec } = makeTool()
  const first = await tool.execute({ plan: plan([task({ goal: '第一版' })]), workspace }, exec)
  assert.equal(first.ok, true)
  await rm(join(first.runDir, '校验状态.json'), { force: true })
  const second = await tool.execute({ plan: plan([task({ goal: '第二版' })]), workspace }, exec)
  assert.equal(second.ok, true)
  assert.equal(second.runDir, first.runDir)
  const files = await readdir(first.runDir)
  assert.ok(files.some((name) => name.startsWith(`${FILE_PLAN}.bak-`)), files.join(','))
  assert.match(await readFile(second.plan.path, 'utf8'), /第二版/)
})

test('task ids that sanitize to the same record filename are rejected before acceptance', async () => {
  const workspace = await tempWorkspace()
  const { tool, exec } = makeTool()
  const result = await tool.execute({
    plan: plan([
      task({ id: 'T1/A', goal: 'A' }),
      task({ id: 'T1_A', goal: 'B' }),
    ]),
    workspace,
  }, exec)
  assert.equal(result.ok, false)
  assert.ok(result.reasons.some((reason) => reason.code === 'task-id-collision'), JSON.stringify(result.reasons))
  assert.equal(result.plan, null)
})

test('a padded pool row still excludes the session model and rejects self-route tasks', async () => {
  const workspace = await tempWorkspace()
  try {
    const deps = fakeDeps({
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
    })
    const { tool, exec } = makeTool({ deps })
    const result = await tool.execute({
      plan: plan([task({ route: { provider: 'kimi', model: 'kimi-k2' } })]),
      workspace,
    }, exec)
    assert.equal(result.ok, false)
    const self = result.reasons.find((reason) => reason.code === 'route-self')
    assert.ok(self, JSON.stringify(result.reasons))
    assert.match(self.message, /kimi\/kimi-k2/)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('独立任务多于并发上限时放行，但提示会分波执行', async () => {
  const workspace = await tempWorkspace()
  const { tool, exec } = makeTool()
  const tasks = [task({ id: 'T1' }), task({ id: 'T2' }), task({ id: 'T3' })]
  const result = await tool.execute({ plan: plan(tasks), workspace }, exec)
  assert.equal(result.ok, true)
  assert.equal(result.peakParallelism, 3)
  assert.ok(result.notes.some((note) => /分波执行/.test(note.message)))
})

test('派发单不是合法 JSON 时给出可回灌原因且不写派发单', async () => {
  const workspace = await tempWorkspace()
  const { tool, exec } = makeTool()
  const result = await tool.execute({ plan: '{"tasks": [', workspace }, exec)

  assert.equal(result.ok, false)
  assert.equal(result.next, 'rewrite')
  assert.ok(codes(result).includes('invalid-json'))
  assert.match(tool.output.render({}, result)[0].text, /JSON/)
  await assert.rejects(readFile(join(result.runDir, FILE_PLAN), 'utf8'), /ENOENT/)
})

test('派发单显式要求超过中心上限的并发被拒', async () => {
  const workspace = await tempWorkspace()
  const { tool, exec } = makeTool()
  const result = await tool.execute({ plan: { tasks: [task()], concurrency: 3 }, workspace }, exec)

  const reason = result.reasons.find((item) => item.code === 'concurrency-exceeded')
  assert.ok(reason)
  assert.match(reason.message, /3/)
  assert.match(reason.message, /2/)
  assert.equal(result.peakParallelism, 1)
})

test('号池数据不可用时直接交用户拍板，不消耗重写轮次', async () => {
  const workspace = await tempWorkspace()
  const { tool, exec } = makeTool({ deps: fakeDeps({ readStore: async () => { throw new Error('store 坏了') } }) })
  const result = await tool.execute({ plan: plan([task()]), workspace }, exec)

  assert.equal(result.ok, false)
  assert.equal(result.next, 'ask-user')
  assert.ok(result.reasons.some((reason) => reason.code === 'route-data-unavailable'))
  assert.match(result.reasons[0].message, /store 坏了/)
})

test('纯函数：依赖成环与峰值并发', () => {
  assert.deepEqual(findDependencyCycle([{ id: 'T1', depends_on: ['T2'] }, { id: 'T2', depends_on: ['T1'] }]), ['T1', 'T2', 'T1'])
  assert.equal(findDependencyCycle([{ id: 'T1', depends_on: [] }, { id: 'T2', depends_on: ['T1'] }]), null)

  assert.equal(computePeakParallelism([{ id: 'T1' }, { id: 'T2' }, { id: 'T3' }]), 3)
  assert.equal(computePeakParallelism([{ id: 'T1' }, { id: 'T2', depends_on: ['T1'] }]), 1)
  assert.equal(
    computePeakParallelism([
      { id: 'T1' },
      { id: 'T2' },
      { id: 'T3', depends_on: ['T1'] },
      { id: 'T4', depends_on: ['T1'] },
    ]),
    2,
  )
})

test('本轮目录按分钟命名，重复执行复用同一轮，强制新开时追加序号', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dispatch-center-run-'))
  const now = new Date(2026, 11, 11, 14, 20, 0)
  assert.equal(formatRunName(now), '20261211-1420')

  const first = await resolveRunDir({ root, now })
  assert.equal(first.name, '20261211-1420')
  assert.equal(first.created, true)
  const again = await resolveRunDir({ root, now })
  assert.equal(again.created, false)
  assert.equal(again.dir, first.dir)

  const second = await startNewRun({ root, now })
  assert.equal(second.name, '20261211-1420-2')
  assert.notEqual(second.dir, first.dir)
  assert.equal((await resolveRunDir({ root, now })).name, '20261211-1420-2')

  // 一轮可能跨分钟：14:21 未显式新开时必须继续复用，不能把派发单和记录拆成两个目录。
  const later = new Date(2026, 11, 11, 14, 21, 0)
  assert.equal((await resolveRunDir({ root, now: later })).name, '20261211-1420-2')
  // 显式开新一轮才换到新分钟的名字。
  assert.equal((await startNewRun({ root, now: later })).name, '20261211-1421')

  // 收尾清指针后，下一次自动落到新的本轮目录。
  await endRun({ root })
  assert.equal((await resolveRunDir({ root, now: new Date(2026, 11, 11, 14, 22, 0) })).name, '20261211-1422')
})