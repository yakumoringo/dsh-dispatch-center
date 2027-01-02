import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { RECORD_BODY_LIMIT, createCenterRecordTool } from '../lib/center-record.js'
import { FILE_PLAN, writeSnapshot } from '../lib/ledger.js'
import { renderDispatchPlan } from '../lib/plan.js'
import { endRun, resolveRunDir, startNewRun } from '../lib/run-dir.js'

const NOW = new Date(2026, 11, 11, 14, 20, 0)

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

function makePlan(tasks) {
  return { tasks }
}

async function tempWorkspace() {
  return mkdtemp(join(tmpdir(), 'dispatch-center-record-'))
}

async function setupRun(workspace, tasks, { now = NOW } = {}) {
  const root = join(workspace, '.dispatch-center')
  const run = await resolveRunDir({ root, now })
  const source = makePlan(tasks)
  const raw = JSON.stringify(source, null, 2)
  await writeSnapshot(join(run.dir, FILE_PLAN), renderDispatchPlan(source, { raw, now }))
  return { root, run, plan: source }
}

function recordArgs(overrides = {}) {
  return {
    task_id: 'T1',
    request: {
      provider: 'deepseek-official',
      model: 'deepseek-v4',
      prompt: '列出 plugins/ 下的包',
      timeout_ms: 120000,
    },
    reply: 'plugins/ 下有 dsh-dispatch 一个包（center 是其子路径）。',
    usage: { input_tokens: 120, output_tokens: 80, total_tokens: 200 },
    elapsed_ms: 2345,
    finish_reason: 'stop',
    tools_used: ['read', 'grep'],
    tools_missing: ['apply_patch'],
    acceptance: '通过：给出了两个包名',
    ...overrides,
  }
}

function makeTool() {
  return createCenterRecordTool({}, {})
}

test('记录一个任务后，本轮目录下出现该任务的记录文件', async () => {
  const workspace = await tempWorkspace()
  const { run } = await setupRun(workspace, [task()])
  const tool = makeTool()

  const result = await tool.execute({ ...recordArgs(), workspace }, {})

  assert.equal(result.ok, true)
  assert.equal(result.record, join(run.dir, 'T1-记录.md'))
  assert.ok((await readdir(run.dir)).includes('T1-记录.md'))
  const text = await readFile(result.record, 'utf8')
  assert.match(text, /^# T1 — 任务记录/m)
  assert.match(text, /记录序号：1/)
})

test('记录含请求参数、完整回复、用量、耗时、结束原因', async () => {
  const workspace = await tempWorkspace()
  await setupRun(workspace, [task()])
  const tool = makeTool()
  const reply = '第一行回复\n第二行回复：两个包都读完了。'

  const result = await tool.execute({ ...recordArgs({ reply }), workspace }, {})
  const text = await readFile(result.record, 'utf8')

  assert.match(text, /## 派发单原文/)
  assert.match(text, /"goal": "列出插件目录"/)
  assert.match(text, /## 请求参数/)
  assert.match(text, /"provider": "deepseek-official"/)
  assert.match(text, /"timeout_ms": 120000/)
  assert.match(text, /## 完整回复/)
  assert.ok(text.includes(reply))
  assert.match(text, /## 用量与耗时/)
  assert.match(text, /input_tokens/)
  assert.match(text, /output_tokens/)
  assert.match(text, /2345 ms/)
  assert.match(text, /finish_reason.*stop|结束原因.*stop/)
})

test('记录含实际用到的工具与请求了但缺失的工具，两者分开列', async () => {
  const workspace = await tempWorkspace()
  await setupRun(workspace, [task()])
  const tool = makeTool()

  const result = await tool.execute({ ...recordArgs(), workspace }, {})
  const text = await readFile(result.record, 'utf8')

  assert.match(text, /\| 实际用到的工具（模型做了） \| 请求了但缺失的工具（工具没给到） \|/)
  assert.match(text, /\| `read`、`grep` \| `apply_patch` \|/)
  assert.deepEqual(result.toolsUsed, ['read', 'grep'])
  assert.deepEqual(result.toolsMissing, ['apply_patch'])
})

test('记录含验收结论，且允许明确写未通过', async () => {
  const workspace = await tempWorkspace()
  await setupRun(workspace, [task()])
  const tool = makeTool()

  const result = await tool.execute(
    {
      ...recordArgs({ acceptance: '未通过：验收命令没有输出预期的 3 条记录' }),
      workspace,
    },
    {},
  )
  const text = await readFile(result.record, 'utf8')

  assert.equal(result.verdict, 'fail')
  assert.match(text, /\*\*判定：未通过\*\*/)
  assert.match(text, /验收命令没有输出预期的 3 条记录/)
})

test('本轮目录下有整轮派发单摘要与总体结论：最后一条记录自动收口', async () => {
  const workspace = await tempWorkspace()
  const { run } = await setupRun(workspace, [
    task({ id: 'T1', goal: '第一个任务' }),
    task({ id: 'T2', goal: '第二个任务', acceptance: '未通过：缺少证据' }),
  ])
  const tool = makeTool()

  const first = await tool.execute(
    { ...recordArgs({ task_id: 'T1', acceptance: '通过：第一个任务完成' }), workspace },
    {},
  )
  const planSummary = join(run.dir, '_plan.md')
  const interim = await readFile(planSummary, 'utf8')
  assert.match(interim, /^# 本轮派发单与总体结论/m)
  assert.match(interim, /## 派发单摘要/)
  assert.match(interim, /第一个任务/)
  assert.match(interim, /第二个任务/)
  assert.match(interim, /尚未收口/)
  assert.match(interim, /已记录 1\/2 个任务/)
  assert.equal(first.overallConclusion, null)

  const second = await tool.execute(
    { ...recordArgs({ task_id: 'T2', acceptance: '未通过：缺少证据' }), workspace },
    {},
  )
  const final = await readFile(planSummary, 'utf8')
  assert.match(final, /## 总体结论/)
  assert.match(final, /已记录 2\/2 个任务/)
  assert.match(final, /通过 1 个/)
  assert.match(final, /未通过 1 个/)
  assert.match(final, /T2：未通过/)
  assert.ok(second.overallConclusion)
})

test('overall_conclusion 参数优先于自动汇总，且可单独收口', async () => {
  const workspace = await tempWorkspace()
  const { run } = await setupRun(workspace, [task({ id: 'T1' }), task({ id: 'T2' })])
  const tool = makeTool()

  const result = await tool.execute(
    {
      ...recordArgs({ task_id: 'T1', overall_conclusion: '用户拍板：本轮按部分通过收口' }),
      workspace,
    },
    {},
  )
  const text = await readFile(join(run.dir, '_plan.md'), 'utf8')
  assert.equal(result.overallConclusion, '用户拍板：本轮按部分通过收口')
  assert.match(text, /用户拍板：本轮按部分通过收口/)
})

test('同一轮多次记录互不覆盖，不同轮目录不冲突', async () => {
  const workspace = await tempWorkspace()
  const { root, run } = await setupRun(workspace, [task({ id: 'T1' }), task({ id: 'T2' })])
  const tool = makeTool()

  const first = await tool.execute({ ...recordArgs({ task_id: 'T1' }), workspace }, {})
  const firstBytes = await readFile(first.record, 'utf8')

  const second = await tool.execute({ ...recordArgs({ task_id: 'T2' }), workspace }, {})
  assert.notEqual(second.record, first.record)
  assert.equal(await readFile(first.record, 'utf8'), firstBytes)

  const again = await tool.execute({ ...recordArgs({ task_id: 'T1' }), workspace }, {})
  assert.equal(again.record, join(run.dir, 'T1-记录-2.md'))
  assert.equal(await readFile(first.record, 'utf8'), firstBytes)

  // 收尾后开新一轮：目录名递增，记录落到新目录，不碰旧轮。
  await endRun({ root })
  const next = await startNewRun({ root, now: new Date(2026, 11, 11, 14, 21, 0) })
  const nextPlan = makePlan([task({ id: 'T3' })])
  await writeSnapshot(
    join(next.dir, FILE_PLAN),
    renderDispatchPlan(nextPlan, { raw: JSON.stringify(nextPlan, null, 2), now: new Date(2026, 11, 11, 14, 21, 0) }),
  )
  const other = await tool.execute({ ...recordArgs({ task_id: 'T3' }), workspace }, {})

  assert.notEqual(other.runDir, run.dir)
  assert.ok(other.record.startsWith(next.dir))
  assert.equal(await readFile(first.record, 'utf8'), firstBytes)
})

test('正文超过八千字时截断，记录里给出截断位置与全文另存路径', async () => {
  const workspace = await tempWorkspace()
  await setupRun(workspace, [task()])
  const tool = makeTool()
  const longReply = '回'.repeat(12_000)

  const result = await tool.execute({ ...recordArgs({ reply: longReply }), workspace }, {})
  const text = await readFile(result.record, 'utf8')

  assert.equal(RECORD_BODY_LIMIT, 8000)
  assert.equal(result.truncated, true)
  assert.equal(result.truncations[0].field, 'reply')
  assert.equal(result.truncations[0].limit, 8000)
  assert.equal(result.truncations[0].total, 12_000)
  assert.match(text, /截断位置：第 8001 字/)
  assert.match(text, /全文另存：/)
  assert.ok(text.includes('回'.repeat(8000)))
  assert.equal(text.includes(longReply), false)

  assert.ok(result.fullText)
  const full = await readFile(result.fullText, 'utf8')
  assert.ok(full.includes(longReply))
  await stat(result.fullText)
})

test('记录不修改此前已写入的其它任务记录（逐字节对比）', async () => {
  const workspace = await tempWorkspace()
  await setupRun(workspace, [task({ id: 'T1' }), task({ id: 'T2' })])
  const tool = makeTool()

  const first = await tool.execute({ ...recordArgs({ task_id: 'T1' }), workspace }, {})
  const firstBytes = await readFile(first.record, 'utf8')

  const second = await tool.execute({ ...recordArgs({ task_id: 'T2', reply: '第二个任务的回复' }), workspace }, {})
  assert.notEqual(second.record, first.record)
  assert.equal(await readFile(first.record, 'utf8'), firstBytes)
  assert.equal((await readFile(second.record, 'utf8')).includes('第二个任务的回复'), true)
})

// —— P1-2：本轮指针的收尾语义 ——
// 指针文件名与 run-dir.js 的 RUN_POINTER_NAME 保持一致；这里用字面量是为了让测试
// 独立于内部常量导出，改名时这条断言必须一起改（改错会立刻红）。
const POINTER = '.current-run.json'

async function pointerPath(run) {
  return join(run.root, POINTER)
}

async function readPointerBytes(run) {
  return readFile(await pointerPath(run), 'utf8')
}

async function pointerExists(run) {
  try {
    await stat(await pointerPath(run))
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

test('非 final 收口不清本轮指针：同一轮后续记录仍落在原目录', async () => {
  const workspace = await tempWorkspace()
  const { run } = await setupRun(workspace, [task({ id: 'T1' }), task({ id: 'T2' })])
  const tool = makeTool()
  const before = await readPointerBytes(run)

  await tool.execute({ ...recordArgs({ task_id: 'T1' }), workspace }, {})

  assert.equal(await readPointerBytes(run), before)
  const second = await tool.execute({ ...recordArgs({ task_id: 'T2' }), workspace }, {})
  assert.equal(second.runDir, run.dir)
})

test('final 收口清掉本轮指针，下一次记账落到新的轮次目录', async () => {
  const workspace = await tempWorkspace()
  const { root, run } = await setupRun(workspace, [task({ id: 'T1' }), task({ id: 'T2' })])
  const tool = makeTool()

  const first = await tool.execute({ ...recordArgs({ task_id: 'T1' }), workspace, final: true }, {})
  assert.equal(first.ok, true)
  assert.equal(await pointerExists(run), false)
  // 模块级账本根会被上一条用例 latch 住，出现「根切换」类告警是正常的；
  // 这里只关心有没有走到「清理失败」那条分支。
  assert.equal(first.warnings.filter((line) => line.includes('清理失败')).length, 0)
  assert.ok((await readFile(join(run.dir, '_plan.md'), 'utf8')).includes('## 总体结论'))
  const firstBytes = await readFile(first.record, 'utf8')

  const next = await tool.execute({ ...recordArgs({ task_id: 'T2' }), workspace }, {})
  assert.notEqual(next.runDir, run.dir)
  assert.match(next.runDir, /runs[\\/]\d{8}-\d{4}(-\d+)?$/)
  assert.ok(next.record.startsWith(next.runDir))
  // 旧轮记录逐字节不动；指针指向新轮。
  assert.equal(await readFile(first.record, 'utf8'), firstBytes)
  assert.match(await readPointerBytes(run), new RegExp(`"name": "${next.runDir.split(/[\\\\/]/).pop()}"`))
})

test('final 收口时 _plan.md 写失败则保留指针，并在回执里告警', async () => {
  const workspace = await tempWorkspace()
  const { run } = await setupRun(workspace, [task({ id: 'T1' })])
  const tool = makeTool()
  // 把 _plan.md 变成目录：writeAtomic 必失败，模拟摘要在写盘这一步炸掉。
  await mkdir(join(run.dir, '_plan.md'))

  const result = await tool.execute({ ...recordArgs({ task_id: 'T1' }), workspace, final: true }, {})

  assert.equal(result.ok, true)
  assert.ok(result.warnings.some((line) => line.includes('_plan.md 写入失败')))
  // 结论算出来了但没落盘：回执带着结论 + 告警，账本侧保持未收口（指针还在）。
  assert.ok(result.overallConclusion)
  // 摘要没写成功就不许清指针：已写的任务记录留着，下一轮还能接着写同一目录。
  assert.equal(await pointerExists(run), true)
  assert.ok((await readFile(result.record, 'utf8')).includes('## 完整回复'))
})

test('endRun 只把 ENOENT 当无事发生，其它错误照抛不吞', async () => {
  const workspace = await tempWorkspace()
  const { root, run } = await setupRun(workspace, [task()])

  await endRun({ root })
  assert.equal(await pointerExists(run), false)
  // 重复收尾不报错。
  await endRun({ root })

  // 指针位置被换成目录：unlink 会以非 ENOENT 失败，此时必须抛出去让调用方记告警。
  await mkdir(await pointerPath(run))
  await assert.rejects(() => endRun({ root }), (error) => error?.code !== 'ENOENT')
  assert.equal(await pointerExists(run), true)
})

test('验收判定以冒号前的结论标签为准，否定结论不会被「通过」「成功」二字误判', async () => {
  const cases = [
    ['通过：此前失败的用例已修复，重新验收通过', 'pass'],
    ['通过验收：所有断言通过，之前失败的用例已修好', 'pass'],
    ['无法通过：缺少必要字段', 'fail'],
    ['没有通过：结果不符', 'fail'],
    ['未成功：输出为空', 'fail'],
    ['部分通过：3 项里 2 项达标', 'unknown'],
    ['未完全通过：仍有两个阻塞项', 'fail'],
    ['不完全通过：核心功能尚未验收', 'fail'],
    ['未完全通过验收：需补测', 'fail'],
    ['无法完成：缺少必要条件', 'fail'],
    ['是否通过：等待确认', 'unknown'],
    ['通过与否待定：等待复核', 'unknown'],
    ['完成度 80%：还差两项', 'unknown'],
    ['没通过：验收失败', 'fail'],
    ['没有完成：任务中断', 'fail'],
    ['未能成功：执行异常', 'fail'],
    ['未能达标：指标不足', 'fail'],
    ['未完全完成：仍有遗漏', 'fail'],
    ['不合格：缺少必要字段', 'fail'],
    ['完成情况：还有两项未通过，暂不达标', 'fail'],
    ['通过情况：3 项里 1 项通过，2 项未通过', 'fail'],
    ['完成状态：未完成', 'fail'],
    ['验收通过情况：全部通过', 'pass'],
    ['测试结果：全部通过', 'pass'],
    ['通过标准：目前仍未通过', 'fail'],
    ['完成度：尚未完成', 'fail'],
    ['通过条件：目前不合格', 'fail'],
    ['通过标准：请查收', 'unknown'],
    ['完成情况：三项均已完成', 'pass'],
    ['通过情况：全部通过', 'pass'],
    ['未全部通过：仍有两项失败', 'fail'],
    ['未全部完成：仍有遗漏', 'fail'],
    ['没有全部通过：尚需返修', 'fail'],
    ['完成情况：未全部完成', 'fail'],
    ['全部通过：验收完成', 'pass'],
  ]
  for (const [acceptance, expected] of cases) {
    const workspace = await tempWorkspace()
    await setupRun(workspace, [task()])
    const result = await makeTool().execute({ ...recordArgs({ acceptance }), workspace }, {})
    assert.equal(result.verdict, expected, acceptance)
  }
})
