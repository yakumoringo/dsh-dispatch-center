import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  LEDGER_DIR_ENV,
  FILE_CAPABILITY,
  FILE_COMMANDER,
  FILE_PLAN,
  formatStamp,
  resetLedgerRootLatch,
  resolveLatchedLedgerRoot,
  resolveLedgerRoot,
  writeWithBackup,
} from '../lib/ledger.js'

import { createCenterPrepareTool } from '../lib/center-prepare.js'
import { createCenterRecordTool } from '../lib/center-record.js'
import { createCenterStatusTool } from '../lib/center-status.js'
import { createCenterValidateTool } from '../lib/center-validate.js'

async function tempRoot() {
  return mkdtemp(join(tmpdir(), 'dispatch-center-'))
}

test('默认账本根是工作区下的 .dispatch-center', () => {
  const root = resolveLedgerRoot({ workspace: 'C:/工作区示例', env: {} })
  assert.equal(root, join('C:/工作区示例', '.dispatch-center').replace(/\//g, '\\'))
})

test('环境变量覆盖账本根，空值回落到默认位置', () => {
  const custom = resolveLedgerRoot({ workspace: 'C:/工作区示例', env: { [LEDGER_DIR_ENV]: 'C:/临时账本' } })
  assert.equal(custom, 'C:\\临时账本')

  const fallback = resolveLedgerRoot({ workspace: 'C:/工作区示例', env: { [LEDGER_DIR_ENV]: '   ' } })
  assert.equal(fallback, join('C:/工作区示例', '.dispatch-center').replace(/\//g, '\\'))
})

function isolateLatch(t) {
  resetLedgerRootLatch()
  t.after(resetLedgerRootLatch)
}

test('显式 workspace A 的账本根供后续省略 workspace 的调用沿用', (t) => {
  isolateLatch(t)
  const workspace = join(tmpdir(), 'workspace-A')
  const root = join(workspace, '.dispatch-center')
  assert.deepEqual(resolveLatchedLedgerRoot({ workspace, env: {} }), { root, source: 'workspace', warning: null })
  assert.deepEqual(resolveLatchedLedgerRoot({ env: {} }), { root, source: 'latch', warning: null })
})

test('环境变量覆盖已记录的根和显式 workspace，且不更新记录', (t) => {
  isolateLatch(t)
  const workspace = join(tmpdir(), 'workspace-A')
  const root = join(tmpdir(), 'env-ledger')
  resolveLatchedLedgerRoot({ workspace, env: {} })
  const env = { [LEDGER_DIR_ENV]: ` ${root} ` }
  assert.deepEqual(resolveLatchedLedgerRoot({ env }), { root, source: 'env', warning: null })
  const envName = 'CUSTOM_TEST_LEDGER_DIR'
  assert.deepEqual(resolveLatchedLedgerRoot({ workspace: join(tmpdir(), 'workspace-B'), env: { [envName]: root }, envName }), {
    root, source: 'env', warning: null,
  })
  assert.deepEqual(resolveLatchedLedgerRoot({ env: { [LEDGER_DIR_ENV]: '   ' } }), {
    root: join(workspace, '.dispatch-center'), source: 'latch', warning: null,
  })
})

test('未记录且省略 workspace 时使用 cwd，且不产生记录', (t) => {
  isolateLatch(t)
  assert.deepEqual(resolveLatchedLedgerRoot({ env: {} }), {
    root: join(process.cwd(), '.dispatch-center'), source: 'cwd', warning: null,
  })
  const nextCwd = join(tmpdir(), 'different-cwd')
  t.mock.method(process, 'cwd', () => nextCwd)
  assert.deepEqual(resolveLatchedLedgerRoot({ env: {} }), {
    root: join(nextCwd, '.dispatch-center'), source: 'cwd', warning: null,
  })
})

test('显式 workspace B 覆盖已记录的 A，并报告账本根切换', (t) => {
  isolateLatch(t)
  const a = join(tmpdir(), 'workspace-A')
  const b = join(tmpdir(), 'workspace-B')
  const oldRoot = resolveLatchedLedgerRoot({ workspace: a, env: {} }).root
  const root = join(b, '.dispatch-center')
  const selected = resolveLatchedLedgerRoot({ workspace: b, env: {} })
  assert.equal(selected.root, root)
  assert.equal(selected.source, 'workspace')
  assert.ok(selected.warning.includes(oldRoot) && selected.warning.includes(root))
  assert.deepEqual(resolveLatchedLedgerRoot({ env: {} }), { root, source: 'latch', warning: null })
  assert.deepEqual(resolveLatchedLedgerRoot({ workspace: b, env: {} }), { root, source: 'workspace', warning: null })
})

test('四个工具共用账本根，并在显式切换时渲染提示', async (t) => {
  isolateLatch(t)
  const base = await tempRoot()
  t.after(() => rm(base, { recursive: true }))
  const workspace = join(base, 'A')
  const other = join(base, 'B')
  const settings = { ledgerEnv: 'DSH_TEST_SHARED_LEDGER_DIR' }
  const route = { provider: 'test', model: 'model' }
  const loadDeps = async () => ({
    readStore: async () => ({ pool: [route] }),
    resolveDispatchTools: () => ({ names: ['read'] }),
    warnings: [],
  })
  const prepare = createCenterPrepareTool({}, settings, loadDeps)
  const validate = createCenterValidateTool({}, settings, loadDeps)
  const record = createCenterRecordTool({}, settings)
  const status = createCenterStatusTool({}, settings)
  const plan = { tasks: [{
    id: 'T1', goal: '读取文件', context: '测试', route, tools: 'read',
    acceptance: '读完', output_format: '文本', depends_on: [],
  }] }
  const recordArgs = { task_id: 'T1', acceptance: '通过：读完', finish_reason: 'stop', elapsed_ms: 1, request: {} }
  const prepared = await prepare.execute({ workspace, goal: '读取文件' }, {})
  assert.equal(prepared.root, join(workspace, '.dispatch-center'))
  const validated = await validate.execute({ plan }, {})
  assert.equal(validated.ok, true)
  assert.equal(validated.plan.topPath, join(prepared.root, FILE_PLAN))
  const recorded = await record.execute(recordArgs, {})
  assert.equal(recorded.runDir, validated.runDir)
  const reconciled = await status.execute({})
  assert.equal(reconciled.runDir, validated.runDir)
  assert.equal(reconciled.planPath, validated.plan.path)
  assert.equal(reconciled.progress.complete, true)

  const calls = [
    [prepare, { goal: '读取文件' }],
    [validate, { plan }],
    [record, recordArgs],
    [status, {}],
  ]
  for (const [tool, inputs] of calls) {
    resolveLatchedLedgerRoot({ workspace, env: {} })
    const args = { ...inputs, workspace: other }
    const result = await tool.execute(args, {})
    const text = tool.output.render(args, result)[0].text
    const warning = text.split('\n').find((line) => line.includes('账本根切换为'))
    assert.ok(warning?.includes(prepared.root) && warning.includes(join(other, '.dispatch-center')), tool.name)
  }
})

test('写入后文件存在且内容完整', async () => {
  const root = await tempRoot()
  const file = join(root, FILE_COMMANDER)
  const result = await writeWithBackup(file, '# 总指挥\n\n目标：测试\n', { now: new Date('2026-12-11T06:00:00Z') })

  assert.equal(result.backup, null)
  assert.equal(await readFile(file, 'utf8'), '# 总指挥\n\n目标：测试\n')
})

test('重写前保留带时间戳的备份，同一时刻再写会追加序号', async () => {
  const root = await tempRoot()
  const file = join(root, FILE_COMMANDER)
  const now = new Date('2026-12-11T06:07:08Z')
  const stamp = formatStamp(now)

  await writeWithBackup(file, '第一版', { now })
  const second = await writeWithBackup(file, '第二版', { now })
  const third = await writeWithBackup(file, '第三版', { now })

  assert.match(second.backup, new RegExp(`\\.bak-${stamp}$`))
  assert.match(third.backup, new RegExp(`\\.bak-${stamp}-2$`))
  assert.equal(await readFile(second.backup, 'utf8'), '第一版')
  assert.equal(await readFile(third.backup, 'utf8'), '第二版')
  assert.equal(await readFile(file, 'utf8'), '第三版')

  const backups = (await readdir(root)).filter((name) => name.includes('.bak-'))
  assert.equal(backups.length, 2)
})

test('账本文件名固定为总指挥与能力清单', () => {
  assert.equal(FILE_COMMANDER, '总指挥.md')
  assert.equal(FILE_CAPABILITY, '能力清单.md')
})