import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createCenterRecordTool, extractPlanRaw } from '../lib/center-record.js'
import { createCenterStatusTool } from '../lib/center-status.js'
import { FILE_PLAN, writeSnapshot } from '../lib/ledger.js'
import { renderDispatchPlan } from '../lib/plan.js'
import { resolveRunDir, startNewRun } from '../lib/run-dir.js'

const NOW = new Date(2026, 11, 11, 15, 10, 0)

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

function makePlan(tasks, extra = {}) {
  return { tasks, ...extra }
}

async function tempWorkspace() {
  return mkdtemp(join(tmpdir(), 'dispatch-center-status-'))
}

async function setupRun(workspace, source, { now = NOW } = {}) {
  const root = join(workspace, '.dispatch-center')
  const run = await resolveRunDir({ root, now })
  const raw = JSON.stringify(source, null, 2)
  await writeSnapshot(join(run.dir, FILE_PLAN), renderDispatchPlan(source, { raw, now }))
  return { root, run, plan: source }
}

function makeTool() {
  return createCenterStatusTool({}, {})
}

function renderOf(result) {
  return makeTool().output.render({}, result)[0].text
}

/** 走真实的 center_record 落一条记录，保证记录格式与票 04 一致。 */
async function recordTask(workspace, taskId, acceptance = '通过：完成') {
  const tool = createCenterRecordTool({}, {})
  return tool.execute(
    {
      task_id: taskId,
      request: { provider: 'deepseek-official', model: 'deepseek-v4', prompt: '执行任务' },
      reply: `${taskId} 的回复`,
      usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
      elapsed_ms: 12,
      finish_reason: 'stop',
      tools_used: [],
      tools_missing: [],
      acceptance,
      workspace,
    },
    {},
  )
}

/** 手写一条「有记录但验收为空」的记录：判定是待判定，后面没有验收原文。 */
async function writeEmptyAcceptanceRecord(runDir, taskId) {
  await writeFile(
    join(runDir, `${taskId}-记录.md`),
    [
      `# ${taskId} — 任务记录`,
      '',
      '- 轮次：20261211-1510',
      '- 记录序号：1',
      '',
      '## 验收结论',
      '',
      '**判定：待判定**',
      '',
      '',
    ].join('\n'),
    'utf8',
  )
}

/** 递归快照：相对路径 + 是否目录 + 字节 + mtime。用来证明对账一个字节都没动。 */
async function snapshotTree(dir) {
  const entries = []
  const walk = async (current, prefix) => {
    let items
    try {
      items = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    items.sort((left, right) => left.name.localeCompare(right.name))
    for (const item of items) {
      const full = join(current, item.name)
      const info = await stat(full)
      entries.push({
        path: `${prefix}${item.name}`,
        dir: item.isDirectory(),
        bytes: info.size,
        mtimeMs: info.mtimeMs,
      })
      if (item.isDirectory()) await walk(full, `${prefix}${item.name}/`)
    }
  }
  await walk(dir, '')
  return entries
}

/** 独立算一遍账本体积与文件数，用来校验工具报的数字不是拍脑袋。 */
async function measureLedger(root) {
  let files = 0
  let bytes = 0
  const walk = async (current) => {
    let items
    try {
      items = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const item of items) {
      const full = join(current, item.name)
      if (item.isDirectory()) {
        await walk(full)
        continue
      }
      files += 1
      bytes += (await stat(full)).size
    }
  }
  await walk(root)
  return { files, bytes }
}

test('全部任务都有记录且验收非空时，报无缺口', async () => {
  const workspace = await tempWorkspace()
  const { run } = await setupRun(workspace, makePlan([task({ id: 'T1' }), task({ id: 'T2' })]))
  await recordTask(workspace, 'T1', '通过：给出了清单')
  // 未通过也是「验过了」：有判定就不算「记了没验收」。
  await recordTask(workspace, 'T2', '未通过：缺少第二个目录')

  const result = await makeTool().execute({ workspace }, {})

  assert.equal(result.ok, true)
  assert.equal(result.baseline, 'run-plan')
  assert.equal(result.runDir, run.dir)
  assert.deepEqual(result.gaps.dispatchedNotRecorded, [])
  assert.deepEqual(result.gaps.recordedNotAccepted, [])
  assert.equal(result.progress.total, 2)
  assert.equal(result.progress.recorded, 2)
  assert.equal(result.progress.accepted, 2)
  assert.equal(result.progress.gapCount, 0)
  assert.equal(result.progress.complete, true)
  assert.match(renderOf(result), /无缺口/)
})

test('有任务缺失记录时，被列进「派了但没记录」', async () => {
  const workspace = await tempWorkspace()
  await setupRun(
    workspace,
    makePlan([task({ id: 'T1', goal: '第一个任务' }), task({ id: 'T2', goal: '第二个任务' }), task({ id: 'T3' })]),
  )
  await recordTask(workspace, 'T1')

  const result = await makeTool().execute({ workspace }, {})

  assert.deepEqual(
    result.gaps.dispatchedNotRecorded.map((item) => item.taskId),
    ['T2', 'T3'],
  )
  assert.equal(result.progress.total, 3)
  assert.equal(result.progress.recorded, 1)
  assert.equal(result.progress.accepted, 1)
  assert.equal(result.progress.gapCount, 2)
  assert.equal(result.progress.complete, false)

  const text = renderOf(result)
  assert.match(text, /派了但没记录/)
  assert.match(text, /T2/)
  assert.match(text, /T3/)
})

test('有记录但验收为空时，被列进「记了没验收」', async () => {
  const workspace = await tempWorkspace()
  const { run } = await setupRun(workspace, makePlan([task({ id: 'T1' })]))
  await writeEmptyAcceptanceRecord(run.dir, 'T1')

  const result = await makeTool().execute({ workspace }, {})

  assert.equal(result.gaps.dispatchedNotRecorded.length, 0)
  assert.equal(result.gaps.recordedNotAccepted.length, 1)
  assert.equal(result.gaps.recordedNotAccepted[0].taskId, 'T1')
  assert.equal(result.gaps.recordedNotAccepted[0].record, join(run.dir, 'T1-记录.md'))
  assert.equal(result.progress.recorded, 1)
  assert.equal(result.progress.accepted, 0)
  assert.equal(result.progress.gapCount, 1)
  assert.match(renderOf(result), /记了没验收/)
})

test('派发单带派发标记时，从未派发的任务被列进第三类缺口', async () => {
  const markedByList = await tempWorkspace()
  await setupRun(
    markedByList,
    makePlan([task({ id: 'T1' }), task({ id: 'T2' })], { dispatched_tasks: ['T1'] }),
  )
  const first = await makeTool().execute({ workspace: markedByList }, {})

  assert.equal(first.gaps.neverDispatchedAvailable, true)
  assert.deepEqual(first.gaps.dispatchedNotRecorded.map((item) => item.taskId), ['T1'])
  assert.deepEqual(first.gaps.neverDispatched.map((item) => item.taskId), ['T2'])
  assert.match(renderOf(first), /从没派发/)

  // 任务级标记同样可用：dispatched:true 与 status:"pending" 给出同一分类。
  const markedByTask = await tempWorkspace()
  await setupRun(
    markedByTask,
    makePlan([task({ id: 'T1', dispatched: true }), task({ id: 'T2', status: 'pending' })]),
  )
  const second = await makeTool().execute({ workspace: markedByTask }, {})

  assert.equal(second.gaps.neverDispatchedAvailable, true)
  assert.deepEqual(second.gaps.dispatchedNotRecorded.map((item) => item.taskId), ['T1'])
  assert.deepEqual(second.gaps.neverDispatched.map((item) => item.taskId), ['T2'])
})

test('派发单没有派发标记时，第三类明确降级为判据不可用，不瞎猜', async () => {
  const workspace = await tempWorkspace()
  await setupRun(workspace, makePlan([task({ id: 'T1' }), task({ id: 'T2' })]))

  const result = await makeTool().execute({ workspace }, {})

  assert.equal(result.gaps.neverDispatchedAvailable, false)
  assert.deepEqual(result.gaps.neverDispatched, [])
  assert.deepEqual(
    result.gaps.dispatchedNotRecorded.map((item) => item.taskId),
    ['T1', 'T2'],
  )
  assert.ok(result.notes.some((note) => /派发标记/.test(note) && /无法判定/.test(note)))
  assert.match(renderOf(result), /判据不可用/)
})

test('账本统计报出文件数、总字节与备份是否存在', async () => {
  const workspace = await tempWorkspace()
  const { root, run } = await setupRun(workspace, makePlan([task({ id: 'T1' })]))
  await recordTask(workspace, 'T1')
  await writeFile(join(run.dir, '总指挥.md.bak-20261211-140000'), '旧版总指挥', 'utf8')

  const result = await makeTool().execute({ workspace }, {})
  const measured = await measureLedger(root)

  assert.equal(result.ledger.exists, true)
  assert.equal(result.ledger.fileCount, measured.files)
  assert.equal(result.ledger.totalBytes, measured.bytes)
  assert.equal(result.ledger.backup.exists, true)
  assert.equal(result.ledger.backup.count, 1)
  assert.equal(result.ledger.runs, 1)

  const text = renderOf(result)
  assert.match(text, new RegExp(`${measured.files} 个文件`))
  assert.match(text, /备份：存在/)
})

test('对账只读：调用前后账本目录清单、字节与 mtime 完全不变，两次输出一致', async () => {
  const workspace = await tempWorkspace()
  await setupRun(workspace, makePlan([task({ id: 'T1' }), task({ id: 'T2' })]))
  await recordTask(workspace, 'T1', '通过：完成')
  const tool = makeTool()

  const before = await snapshotTree(workspace)
  const first = await tool.execute({ workspace }, {})
  const second = await tool.execute({ workspace }, {})
  const after = await snapshotTree(workspace)

  assert.deepEqual(first, second)
  assert.deepEqual(after, before)
  assert.equal(first.gaps.dispatchedNotRecorded.length, 1)
})

test('账本为空时按「无基准可对账」返回，不报错也不建目录', async () => {
  const workspace = await tempWorkspace()

  const result = await makeTool().execute({ workspace }, {})

  assert.equal(result.ok, true)
  assert.equal(result.baseline, 'none')
  assert.equal(result.runDir, null)
  assert.equal(result.planPath, null)
  assert.equal(result.progress.total, 0)
  assert.equal(result.progress.gapCount, 0)
  assert.deepEqual(result.gaps.neverDispatched, [])
  assert.equal(result.ledger.exists, false)
  assert.equal(result.ledger.fileCount, 0)
  assert.ok(result.notes.some((note) => /无基准可对账/.test(note)))
  assert.match(renderOf(result), /无基准可对账/)
  assert.deepEqual(await readdir(workspace), [])
})

test('本轮目录不存在但顶层有派发单时，按顶层基准把任务全列为缺口', async () => {
  const workspace = await tempWorkspace()
  const { root, run } = await setupRun(workspace, makePlan([task({ id: 'T1' }), task({ id: 'T2' })]))
  // 用顶层留档模拟「本轮目录已不在、只剩最近一轮派发单」；目标目录先清掉。
  const raw = JSON.stringify(makePlan([task({ id: 'T1' }), task({ id: 'T2' })]), null, 2)
  await writeSnapshot(join(root, FILE_PLAN), renderDispatchPlan(JSON.parse(raw), { raw, now: NOW }))
  await rm(run.dir, { recursive: true, force: true })

  const result = await makeTool().execute({ workspace }, {})

  assert.equal(result.baseline, 'top-plan')
  assert.equal(result.runDir, null)
  assert.equal(result.progress.total, 2)
  assert.equal(result.progress.recorded, 0)
  assert.deepEqual(result.gaps.dispatchedNotRecorded.map((item) => item.taskId), ['T1', 'T2'])
  assert.ok(result.notes.some((note) => /本轮目录/.test(note)))
})

test('plan raw extraction uses the real trailing fence even when task text repeats the heading', async () => {
  const source = makePlan([
    task({
      context: '示例：\n## 派发单原文（JSON）\n\n```json\n{"tasks":"fake"}\n```\n以上是旧格式。',
    }),
  ])
  const raw = JSON.stringify(source, null, 2)
  const markdown = renderDispatchPlan(source, { raw, now: NOW })
  assert.deepEqual(JSON.parse(extractPlanRaw(markdown)), source)

  // Even a heading-like string inside the real JSON must not win over the fence.
  const other = makePlan([task({ context: '正文提到 ## 派发单原文（JSON） 这一节' })])
  const otherRaw = JSON.stringify(other, null, 2)
  assert.equal(extractPlanRaw(renderDispatchPlan(other, { raw: otherRaw, now: NOW })), otherRaw)
  assert.equal(extractPlanRaw('# 没有围栏\n\n## 派发单原文（JSON）\n\n```json\n{"tasks":[]}\n'), '')
})

test('a plan that exists but cannot be parsed falls back to the top-level plan, not zero tasks', async () => {
  const workspace = await tempWorkspace()
  try {
    const { root, run } = await setupRun(workspace, makePlan([task({ id: 'T1' })]))
    const raw = JSON.stringify(makePlan([task({ id: 'T1' })]), null, 2)
    await writeSnapshot(join(root, FILE_PLAN), renderDispatchPlan(JSON.parse(raw), { raw, now: NOW }))
    // Break the run copy: the file is there, but it carries no JSON fence.
    await writeSnapshot(join(run.dir, FILE_PLAN), '# 派发单\n\n内容已损坏\n')

    const result = await makeTool().execute({ workspace }, {})
    assert.equal(result.baseline, 'top-plan')
    assert.equal(result.progress.total, 1)
    assert.equal(result.progress.complete, false)
    assert.ok(result.warnings.some((warning) => warning.includes('围栏')))
    assert.ok(result.notes.some((note) => note.includes('顶层')))

    // With both copies unusable there is no baseline: never "0 tasks, 0 gaps".
    await writeSnapshot(join(root, FILE_PLAN), '# 派发单\n\n也损坏了\n')
    const none = await makeTool().execute({ workspace }, {})
    assert.equal(none.baseline, 'none')
    assert.equal(none.progress.complete, false)
    assert.equal(none.warnings.length, 2)
    assert.ok(none.notes.some((note) => /无法解析/.test(note)))
    assert.match(renderOf(none), /无基准可对账/)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a plan-less new run falls back to the top plan and reconciles that plan own run records', async () => {
  const workspace = await tempWorkspace()
  try {
    const source = makePlan([task({ id: 'T1' }), task({ id: 'T2' })])
    const { root, run } = await setupRun(workspace, source)
    const raw = JSON.stringify(source, null, 2)
    await writeSnapshot(join(root, FILE_PLAN), renderDispatchPlan(source, { raw, now: NOW }))
    await recordTask(workspace, 'T2', '通过：旧轮完成')
    // A new round exists with no plan yet, e.g. a failed center_validate opened it.
    await startNewRun({ root, now: new Date(2026, 11, 11, 15, 12, 0) })
    const result = await makeTool().execute({ workspace }, {})
    assert.equal(result.baseline, 'top-plan')
    assert.equal(result.progress.recorded, 1, 'records come from the run that owns the top plan')
    assert.equal(result.progress.accepted, 1)
    assert.deepEqual(result.gaps.dispatchedNotRecorded.map((item) => item.taskId), ['T1'])
    assert.ok(result.notes.some((note) => note.includes('历史轮次目录')), result.notes.join('|'))
    assert.notEqual(result.runName, run.name)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a valid JSON non-plan is not a valid baseline and falls back to the top plan', async () => {
  const workspace = await tempWorkspace()
  try {
    const source = makePlan([task({ id: 'T1' })])
    const { root, run } = await setupRun(workspace, source)
    const raw = JSON.stringify(source, null, 2)
    await writeSnapshot(join(root, FILE_PLAN), renderDispatchPlan(source, { raw, now: NOW }))
    for (const bad of ['null', '[]', '{"tasks":{}}', '{"tasks":[]}']) {
      const markdown = `# 派发单\n\n## 派发单原文（JSON）\n\n\`\`\`json\n${bad}\n\`\`\`\n`
      await writeFile(join(run.dir, FILE_PLAN), markdown, 'utf8')
      const result = await makeTool().execute({ workspace }, {})
      assert.equal(result.baseline, 'top-plan', `bad shape ${bad} must not be a run baseline`)
      assert.equal(result.progress.total, 1)
      assert.ok(result.warnings.some((warning) => warning.includes('不是有效的派发单')), `bad shape ${bad}: ${result.warnings.join('|')}`)
    }
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})
