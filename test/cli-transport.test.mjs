import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { PassThrough } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { dispatchModelTool } from '../index.js'
import { createPoolState } from '../pool.js'
import { writeStore } from '../store.js'
import {
  sanitizeCliConfig, resolveCliRoute, cliTaskText, parseCliEvents, cliFailureText,
  runCliTransport, modelOverlayYaml, resolveExecutable,
} from '../lib/cli-transport.js'

const sampleNdjson = [
  JSON.stringify({ type: 'session', sessionId: 'session-abc', cwd: 'E:\\work' }),
  JSON.stringify({ type: 'status', phase: 'turn_start', turn: 1 }),
  JSON.stringify({ type: 'status', phase: 'step_start', turn: 1, step: 1 }),
  JSON.stringify({ type: 'thinking', text: 'hidden' }),
  JSON.stringify({ type: 'tool_call', callId: 'c1', tool: 'read', input: { path: 'x' } }),
  JSON.stringify({ type: 'tool_result', callId: 'c1', status: 'completed', result: 'ok' }),
  JSON.stringify({ type: 'text', text: 'pong' }),
  JSON.stringify({ type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12, cacheReadTokens: 3 } }),
  JSON.stringify({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } }),
  JSON.stringify({ type: 'final', sessionId: 'session-abc', reason: { kind: 'completed' }, text: 'pong' }),
].join('\n') + '\n'

test('sanitizeCliConfig keeps valid route config and drops malformed values', () => {
  const cli = sanitizeCliConfig({
    enabled: true, command: '  dsh.cmd  ', profile: 'headless',
    providers: {
      ali: {
        command: 'C:\\tools\\dsh.cmd',
        patches: ['a.yml', '', 'b.yml', 'x'.repeat(2000)],
        modelMap: { 'deepseek-v4.1-flash-1214': 'mapped-model', bad: 7 },
        permissionModes: { read: 'read-only', none: 'read-only', bogus: 'x' },
        approvalPolicy: 'never', commandArgs: ['--x'], extraArgs: ['--add-dir', 'C:\\work'],
      },
      empty: null, bad: 'drop',
    },
  })
  assert.equal(cli.enabled, true)
  assert.equal(cli.command, 'dsh.cmd')
  assert.deepEqual(Object.keys(cli.providers), ['ali'])
  assert.deepEqual(cli.providers.ali.patches, ['a.yml', 'b.yml'])
  assert.deepEqual(cli.providers.ali.modelMap, { 'deepseek-v4.1-flash-1214': 'mapped-model' })
  assert.deepEqual(cli.providers.ali.permissionModes, { read: 'read-only' })
  assert.equal(sanitizeCliConfig({}).enabled, false)
  assert.deepEqual(sanitizeCliConfig(null).providers, {})
  assert.equal(resolveCliRoute({ enabled: false, providers: { ali: {} } }, 'ali'), undefined)
  const route = resolveCliRoute(sanitizeCliConfig({ enabled: true, providers: { ali: { modelMap: { m: 'mm' } } } }), 'ali')
  assert.equal(route.profile, 'headless')
  assert.equal(route.permissionModes.write, 'workspace-write')
})

test('cliTaskText keeps a lone user turn unchanged and labels richer conversations', () => {
  const user = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]
  assert.equal(cliTaskText(user, undefined), 'hi')
  assert.equal(cliTaskText(user, 'be brief'), '[System]\nbe brief\n\n[Conversation]\n\nuser: hi')
  assert.equal(cliTaskText([
    { role: 'user', content: [{ type: 'text', text: 'q' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'a' }] },
  ], undefined), '[Conversation]\n\nuser: q\n\nassistant: a')
  assert.ok(modelOverlayYaml('ali', 'm').includes('provider: "ali"'))
})

test('parseCliEvents collects answer, usage, tool trace and session', () => {
  const parsed = parseCliEvents(sampleNdjson)
  assert.equal(parsed.text, 'pong')
  assert.equal(parsed.sessionId, 'session-abc')
  assert.equal(parsed.steps, 1)
  assert.equal(parsed.toolCalls, 1)
  assert.deepEqual(parsed.toolNames, ['read'])
  assert.deepEqual(parsed.trace, ['▸ read ✓'])
  assert.deepEqual(parsed.usage, { inputTokens: 10, outputTokens: 2, totalTokens: 12, cacheReadTokens: 3 })
  assert.deepEqual(parsed.finish, { kind: 'stop' })
  assert.throws(() => parseCliEvents('not json'), /malformed JSON/)
})

test('parseCliEvents maps standalone error events and missing terminal events', () => {
  const err = parseCliEvents([
    JSON.stringify({ type: 'error', message: 'offline' }),
  ].join('\n'))
  assert.equal(err.finish.kind, 'error')
  assert.match(cliFailureText(err.finish), /offline/)
  const none = parseCliEvents('')
  assert.equal(none.finish.kind, 'error')
  assert.match(cliFailureText(none.finish), /CLI_NO_FINAL/)
})

async function fakeCliFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-dispatch-cli-test-'))
  const script = join(dir, 'fake-cli.mjs')
  const log = join(dir, 'log.json')
  const source = [
    "import { readFileSync, writeFileSync } from 'node:fs'",
    "const mode = process.env.FAKE_CLI_MODE ?? 'ok'",
    "if (mode === 'early-exit') { process.stderr.write('fatal: bad profile headless'); process.exit(3) }",
    "const task = readFileSync(0, 'utf8')",
    "const args = process.argv.slice(2)",
    "const patchIndex = args.indexOf('--patch')",
    "const patch = patchIndex >= 0 ? readFileSync(args[patchIndex + 1], 'utf8') : ''",
    `writeFileSync(${JSON.stringify(log)}, JSON.stringify({ args, task, patch }))`,
    "if (mode === 'error') { process.stderr.write('CLI exploded\\\\n'); process.exit(2) }",
    "if (mode === 'hang') { setInterval(() => {}, 1000); await new Promise(() => {}) }",
    "if (mode === 'structured-error') { process.stderr.write('startup warning'); console.log(JSON.stringify({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'error', error: { code: 'RATE_LIMITED', message: '429 too many requests' } } })); process.exit(1) }",
    "if (mode === 'error-event-nonzero') { process.stderr.write('startup warning'); console.log(JSON.stringify({ type: 'error', message: 'offline' })); process.exit(3) }",
    "if (mode === 'split-utf8') {",
    "  const nl = String.fromCharCode(10)",
    "  const bytes = Buffer.from(JSON.stringify({ type: 'text', text: '你好世界' }) + nl)",
    "  process.stdout.write(bytes.subarray(0, 5))",
    "  setTimeout(() => {",
    "    process.stdout.write(bytes.subarray(5))",
    "    process.stdout.write(JSON.stringify({ type: 'status', phase: 'turn_end', reason: { kind: 'completed' } }) + nl)",
    "    process.stdout.write(JSON.stringify({ type: 'final', reason: { kind: 'completed' }, text: '你好世界' }) + nl)",
    "    process.exit(0)",
    "  }, 25)",
    "  await new Promise(() => {})",
    "}",
    "const events = [",
    "  { type: 'session', sessionId: 'fake-session' },",
    "  { type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } },",
    "  { type: 'tool_call', callId: 'c1', tool: 'read', input: {} },",
    "  { type: 'tool_result', callId: 'c1', status: 'completed', result: 'ok' },",
    "  { type: 'text', text: 'pong' },",
    "  { type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } },",
    "  { type: 'final', sessionId: 'fake-session', reason: { kind: 'completed' }, text: 'pong' },",
    "]",
    "for (const event of events) process.stdout.write(JSON.stringify(event) + '\\n')",
  ].join('\n')
  await writeFile(script, source, 'utf8')
  return { dir, script, log }
}

test('runCliTransport passes overlay and stdin, parses events, maps model and permission', async () => {
  const fixture = await fakeCliFixture()
  try {
    const route = {
      command: process.execPath, profile: 'headless', commandArgs: [fixture.script], extraArgs: [],
      patches: [], approvalPolicy: 'never', modelMap: { m: 'mapped-m' },
      permissionModes: { read: 'read-only', write: 'workspace-write', full: 'danger-full-access' },
    }
    const result = await runCliTransport({ provider: 'ali', model: 'm', route, task: '只回复：pong', permissionMode: 'read-only', sessionId: 'sess-1' })
    assert.equal(result.text, 'pong')
    assert.equal(result.sessionId, 'fake-session')
    assert.equal(result.finish.kind, 'stop')
    assert.equal(result.usage.totalTokens, 10)
    const log = JSON.parse(await readFile(fixture.log, 'utf8'))
    assert.equal(log.task, '只回复：pong')
    assert.ok(log.args.includes('--profile') && log.args.includes('headless'))
    assert.ok(log.args.includes('--session-id') && log.args.includes('sess-1'))
    assert.ok(log.args.includes('--permission-mode') && log.args.includes('read-only'))
    assert.ok(log.args.includes('--approval-policy') && log.args.includes('never'))
    assert.ok(log.patch.includes('model: "mapped-m"'))
    assert.ok(log.patch.includes('provider: "ali"'))
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
})

test('runCliTransport turns nonzero exit stderr into a CLI_EXIT failure and aborts a hung child', async () => {
  const fixture = await fakeCliFixture()
  const previous = process.env.FAKE_CLI_MODE
  try {
    const route = { command: process.execPath, profile: 'headless', commandArgs: [fixture.script], patches: [], approvalPolicy: 'never', permissionModes: { read: 'read-only' } }
    process.env.FAKE_CLI_MODE = 'error'
    const failed = await runCliTransport({ provider: 'p', model: 'm', route, task: 'x', permissionMode: 'read-only' })
    assert.equal(failed.finish.kind, 'error')
    assert.match(cliFailureText(failed.finish), /CLI exploded/)
    process.env.FAKE_CLI_MODE = 'hang'
    const controller = new AbortController()
    setTimeout(() => controller.abort(new Error('cancelled by test')), 50)
    await assert.rejects(
      () => runCliTransport({ provider: 'p', model: 'm', route, task: 'x', permissionMode: 'read-only', signal: controller.signal }),
      /cancelled by test/,
    )
  } finally {
    if (previous === undefined) delete process.env.FAKE_CLI_MODE
    else process.env.FAKE_CLI_MODE = previous
    await rm(fixture.dir, { recursive: true, force: true })
  }
})

test('dispatch_model uses CLI only for configured providers and rejects unsupported args', async () => {
  const fixture = await fakeCliFixture()
  const dir = await mkdtemp(join(tmpdir(), 'dsh-dispatch-cli-store-'))
  const previousStore = process.env.DSH_DISPATCH_STORE
  process.env.DSH_DISPATCH_STORE = join(dir, 'store.json')
  try {
    await writeStore({
      pool: [{ provider: 'ali', model: 'm' }, { provider: 'direct', model: 'm' }],
      cli: { enabled: true, providers: { ali: { command: process.execPath, commandArgs: [fixture.script] } } },
    })
    let streamCalls = 0
    const ctx = {
      llm: {
        listProviders: () => [{ id: 'ali', name: 'ali' }, { id: 'direct', name: 'direct' }],
        listModels: async () => [{ id: 'm' }],
        listConfigurableProviders: () => [],
        stream: () => { streamCalls += 1; throw new Error('direct stream should not be used for ali') },
      },
      tools: { schemas: () => [], execute: async () => ({ results: [] }) },
    }
    const throttle = { acquire: async () => () => {}, report: () => {} }
    const tool = dispatchModelTool(ctx, createPoolState([
      { provider: 'ali', model: 'm' }, { provider: 'direct', model: 'm' },
    ]), throttle)
    const exec = () => ({ signal: new AbortController().signal, agent: { id: 'agent-test' } })
    const value = await tool.execute({ provider: 'ali', model: 'm', prompt: '只回复：pong', tools: 'read' }, exec())
    assert.equal(value.reply, 'pong')
    assert.equal(value.cli_transport, true)
    assert.equal(value.cli_permission_mode, 'read-only')
    assert.equal(value.cli_session_id, 'fake-session')
    assert.equal(value.usage.total_tokens, 10)
    assert.equal(streamCalls, 0)
    await assert.rejects(
      () => tool.execute({ provider: 'ali', model: 'm', prompt: 'x', tools: 'read', temperature: 0.2 }, exec()),
      /does not support "temperature"/,
    )
    await assert.rejects(
      () => tool.execute({ provider: 'ali', model: 'm', prompt: 'x', tools: ['read'] }, exec()),
      /explicit tools array/,
    )
    await assert.rejects(
      () => tool.execute({ provider: 'ali', model: 'm', prompt: 'x' }, exec()),
      /cannot guarantee a tool-less dispatch/,
    )
    await assert.rejects(
      () => tool.execute({ provider: 'ali', model: 'm', prompt: 'x', tools: 'none' }, exec()),
      /cannot guarantee a tool-less dispatch/,
    )
    await writeStore({ toolAllow: ['read'] })
    await assert.rejects(
      () => tool.execute({ provider: 'ali', model: 'm', prompt: 'x', tools: 'read' }, exec()),
      /cannot enforce the global dispatch tool allowlist/,
    )
  } finally {
    if (previousStore === undefined) delete process.env.DSH_DISPATCH_STORE
    else process.env.DSH_DISPATCH_STORE = previousStore
    await rm(dir, { recursive: true, force: true })
    await rm(fixture.dir, { recursive: true, force: true })
  }
})
test('store persists CLI config and older stores default it to disabled', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-dispatch-cli-store-cfg-'))
  const previous = process.env.DSH_DISPATCH_STORE
  process.env.DSH_DISPATCH_STORE = join(dir, 'store.json')
  try {
    const { readStore, writeStore } = await import('../store.js')
    const initial = await readStore()
    assert.equal(initial.cli.enabled, false)
    assert.deepEqual(initial.cli.providers, {})
    await writeStore({ cli: { enabled: true, command: 'dsh.cmd', providers: { ali: { modelMap: { m: 'mm' }, patches: ['p.yml'] } } } })
    const saved = await readStore()
    assert.equal(saved.cli.enabled, true)
    assert.equal(saved.cli.command, 'dsh.cmd')
    assert.deepEqual(saved.cli.providers.ali.modelMap, { m: 'mm' })
    assert.deepEqual(saved.cli.providers.ali.patches, ['p.yml'])
    await writeStore({ cli: { enabled: false } })
    const toggled = await readStore()
    assert.equal(toggled.cli.enabled, false)
    assert.equal(toggled.cli.command, 'dsh.cmd')
    assert.deepEqual(toggled.cli.providers.ali.patches, ['p.yml'])
    await writeStore({ cli: { providers: { ali: { approvalPolicy: 'ask' } } } })
    const merged = await readStore()
    assert.equal(merged.cli.providers.ali.approvalPolicy, 'ask')
    assert.deepEqual(merged.cli.providers.ali.patches, ['p.yml'])
    assert.deepEqual(merged.cli.providers.ali.modelMap, { m: 'mm' })
  } finally {
    if (previous === undefined) delete process.env.DSH_DISPATCH_STORE
    else process.env.DSH_DISPATCH_STORE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('runCliTransport rejects a pre-aborted signal without spawning', async () => {
  const controller = new AbortController()
  controller.abort(new Error('pre-aborted'))
  let spawned = 0
  const route = { command: process.execPath, profile: 'headless', commandArgs: [], patches: [], approvalPolicy: 'never', permissionModes: { read: 'read-only' } }
  await assert.rejects(
    () => runCliTransport({ provider: 'p', model: 'm', route, task: 'x', permissionMode: 'read-only', signal: controller.signal }, {
      spawn: () => { spawned += 1; throw new Error('must not spawn') },
    }),
    /pre-aborted/,
  )
  assert.equal(spawned, 0)
})

test('runCliTransport waits for close after exit before settling an abort', async () => {
  const child = new EventEmitter()
  child.exitCode = null
  child.signalCode = null
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdin = { on() {}, end() {} }
  const controller = new AbortController()
  const route = { command: 'fake', profile: 'headless', commandArgs: [], patches: [], approvalPolicy: 'never', permissionModes: { read: 'read-only' } }
  let spawnedAt = 0
  const promise = runCliTransport({ provider: 'p', model: 'm', route, task: 'x', permissionMode: 'read-only', signal: controller.signal }, {
    spawn: () => {
      spawnedAt = Date.now()
      setTimeout(() => { child.exitCode = 1; child.emit('exit', 1, null) }, 10)
      setTimeout(() => controller.abort(new Error('abort-after-exit')), 20)
      setTimeout(() => child.emit('close', 1, null), 80)
      return child
    },
  })
  await assert.rejects(() => promise, /abort-after-exit/)
  assert.ok(Date.now() - spawnedAt >= 70, 'must wait for close even after exit')
})

test('runCliTransport reports a termination failure instead of claiming the child stopped', async () => {
  const child = new EventEmitter()
  child.exitCode = null
  child.signalCode = null
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdin = { on() {}, end() {} }
  child.kill = () => {}
  const controller = new AbortController()
  const route = { command: 'fake', profile: 'headless', commandArgs: [], patches: [], approvalPolicy: 'never', permissionModes: { read: 'read-only' } }
  const promise = runCliTransport({ provider: 'p', model: 'm', route, task: 'x', permissionMode: 'read-only', signal: controller.signal }, {
    spawn: () => {
      setTimeout(() => controller.abort(new Error('abort-stuck')), 5)
      return child
    },
    terminationGraceMs: 20, taskkillTimeoutMs: 20,
  })
  await assert.rejects(() => promise, error => error.code === 'CLI_TERMINATION_FAILED' && /did not exit after termination/.test(error.message))
  child.exitCode = 1
  child.emit('close', 1, null)
  await new Promise(resolve => setTimeout(resolve, 10))
})

test('parseCliEvents prioritizes structured failures and keeps explicit error terminals', () => {
  const cases = [
    [
      { type: 'status', phase: 'turn_end', reason: { kind: 'error', error: { code: 'RATE_LIMITED', message: '429 too many requests' } } },
      { type: 'final', reason: { kind: 'error' }, text: '' },
    ],
    [
      { type: 'status', phase: 'turn_end', reason: { kind: 'error', error: { code: 'RATE_LIMITED', message: '429 too many requests' } } },
      { type: 'final', reason: { kind: 'completed' }, text: 'partial' },
    ],
    [
      { type: 'status', phase: 'turn_end', reason: { kind: 'error', error: 'request failed' } },
      { type: 'final', reason: { kind: 'error', failure: { code: 'RATE_LIMITED', message: 'Too many requests', retryAfterMs: 30000 } } },
    ],
    [
      { type: 'status', phase: 'turn_end', reason: { kind: 'error', failure: { code: 'RATE_LIMITED', message: 'Too many requests', retryAfterMs: 30000 } } },
      { type: 'final', reason: { kind: 'error', error: 'request failed' } },
    ],
    [
      { type: 'status', phase: 'turn_end', reason: { kind: 'error', error: 'request failed', failure: { code: 'RATE_LIMITED', message: 'Too many requests' } } },
      { type: 'final', reason: { kind: 'error' }, text: '' },
    ],
  ]
  for (const events of cases) {
    const parsed = parseCliEvents(events.map(event => JSON.stringify(event)).join('\n'))
    assert.equal(parsed.finish.kind, 'error')
    assert.equal(parsed.finish.failure.code, 'RATE_LIMITED')
  }
  const noDetail = parseCliEvents(JSON.stringify({ type: 'final', reason: { kind: 'error' } }))
  assert.equal(noDetail.finish.kind, 'error')
  assert.equal(noDetail.finish.failure.code, 'CLI_ERROR')
  const partial = parseCliEvents([
    JSON.stringify({ type: 'text', text: 'partial answer' }),
    JSON.stringify({ type: 'status', phase: 'turn_end', reason: { kind: 'error' } }),
    JSON.stringify({ type: 'final', reason: { kind: 'completed' } }),
  ].join('\n'))
  assert.equal(partial.finish.kind, 'error')
  assert.equal(partial.finish.failure.code, 'CLI_ERROR')

  const abortedCases = [
    [
      [{ type: 'status', phase: 'turn_end', reason: { kind: 'aborted' } }, { type: 'final', reason: { kind: 'completed' } }],
      parsed => assert.equal(parsed.finish.kind, 'aborted'),
    ],
    [
      [{ type: 'status', phase: 'turn_end', reason: { kind: 'cancelled' } }, { type: 'final', reason: { kind: 'completed' } }],
      parsed => assert.equal(parsed.finish.kind, 'aborted'),
    ],
    [
      [{ type: 'final', reason: { kind: 'completed' } }, { type: 'status', phase: 'turn_end', reason: { kind: 'aborted' } }],
      parsed => assert.equal(parsed.finish.kind, 'aborted'),
    ],
    [
      [{ type: 'status', phase: 'turn_end', reason: { kind: 'aborted' } }, { type: 'status', phase: 'turn_end', reason: { kind: 'error' } }, { type: 'final', reason: { kind: 'completed' } }],
      parsed => assert.equal(parsed.finish.kind, 'aborted'),
    ],
    [
      [{ type: 'status', phase: 'turn_end', reason: { kind: 'aborted' } }, { type: 'final', reason: { kind: 'error', error: 'request failed' } }],
      parsed => { assert.equal(parsed.finish.kind, 'error'); assert.equal(parsed.finish.failure.message, 'request failed') },
    ],
    [
      [{ type: 'status', phase: 'turn_end', reason: { kind: 'aborted' } }, { type: 'final', reason: { kind: 'error', failure: { code: 'RATE_LIMITED', message: 'Too many requests' } } }],
      parsed => { assert.equal(parsed.finish.kind, 'error'); assert.equal(parsed.finish.failure.code, 'RATE_LIMITED') },
    ],
  ]
  for (const [events, check] of abortedCases) {
    check(parseCliEvents(events.map(event => JSON.stringify(event)).join('\n')))
  }
})

test('runCliTransport preserves a structured CLI error over stderr noise', async () => {
  const fixture = await fakeCliFixture()
  const previous = process.env.FAKE_CLI_MODE
  try {
    process.env.FAKE_CLI_MODE = 'structured-error'
    const route = { command: process.execPath, profile: 'headless', commandArgs: [fixture.script], patches: [], approvalPolicy: 'never', permissionModes: { read: 'read-only' } }
    const result = await runCliTransport({ provider: 'p', model: 'm', route, task: 'x', permissionMode: 'read-only' })
    assert.equal(result.finish.kind, 'error')
    assert.equal(result.finish.failure.code, 'RATE_LIMITED')
    assert.match(cliFailureText(result.finish), /429 too many requests/)
  } finally {
    if (previous === undefined) delete process.env.FAKE_CLI_MODE
    else process.env.FAKE_CLI_MODE = previous
    await rm(fixture.dir, { recursive: true, force: true })
  }
})

test('runCliTransport maps an error event plus nonzero exit to CLI_EXIT', async () => {
  const fixture = await fakeCliFixture()
  const previous = process.env.FAKE_CLI_MODE
  try {
    process.env.FAKE_CLI_MODE = 'error-event-nonzero'
    const route = { command: process.execPath, profile: 'headless', commandArgs: [fixture.script], patches: [], approvalPolicy: 'never', permissionModes: { read: 'read-only' } }
    const result = await runCliTransport({ provider: 'p', model: 'm', route, task: 'x', permissionMode: 'read-only' })
    assert.equal(result.finish.kind, 'error')
    assert.equal(result.finish.failure.code, 'CLI_EXIT')
    assert.match(result.finish.failure.message, /code 3/)
    assert.match(result.finish.failure.message, /startup warning|offline/)
  } finally {
    if (previous === undefined) delete process.env.FAKE_CLI_MODE
    else process.env.FAKE_CLI_MODE = previous
    await rm(fixture.dir, { recursive: true, force: true })
  }
})

test('runCliTransport decodes multibyte UTF-8 split across stdout chunks without a final override', async () => {
  const child = new EventEmitter()
  child.exitCode = null
  child.signalCode = null
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.stdin = { on() {}, end() {} }
  let signalSpawned
  const spawned = new Promise(resolve => { signalSpawned = resolve })
  const route = { command: 'fake', profile: 'headless', commandArgs: [], patches: [], approvalPolicy: 'never', permissionModes: { read: 'read-only' } }
  const promise = runCliTransport({ provider: 'p', model: 'm', route, task: 'x', permissionMode: 'read-only' }, { spawn: () => { signalSpawned(); return child } })
  await spawned
  const line = Buffer.from(JSON.stringify({ type: 'text', text: '你好世界' }) + '\n')
  const cut = line.indexOf(Buffer.from('你')) + 1
  child.stdout.write(line.subarray(0, cut))
  await new Promise(resolve => setImmediate(resolve))
  child.stdout.write(line.subarray(cut))
  child.stdout.write(Buffer.from(JSON.stringify({ type: 'final', reason: { kind: 'completed' } }) + '\n'))
  child.stdout.end()
  await new Promise(resolve => setImmediate(resolve))
  child.exitCode = 0
  child.emit('close', 0, null)
  const result = await promise
  assert.equal(result.text, '你好世界')
  assert.equal(result.finish.kind, 'stop')
})

test('resolveExecutable resolves a bare Windows command through PATH and PATHEXT', () => {
  const found = resolveExecutable('dsh', {
    platform: 'win32',
    env: { PATH: 'C:\\bin', PATHEXT: '.EXE;.CMD' },
    exists: candidate => candidate.endsWith('dsh.CMD') || candidate.endsWith('dsh.cmd'),
  })
  assert.match(found, /dsh\.(?:CMD|cmd)$/)
  assert.equal(resolveExecutable('missing', { platform: 'win32', env: { PATH: 'C:\\bin', PATHEXT: '.CMD' }, exists: () => false }), 'missing')
  assert.equal(resolveExecutable('tool', { platform: 'linux' }), 'tool')
})

test('runCliTransport treats a runtime child error as termination failure until close arrives', async () => {
  const child = new EventEmitter()
  child.exitCode = null
  child.signalCode = null
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdin = { on() {}, end() {} }
  child.kill = () => { setImmediate(() => child.emit('error', new Error('kill failed'))) }
  const controller = new AbortController()
  const route = { command: 'fake', profile: 'headless', commandArgs: [], patches: [], approvalPolicy: 'never', permissionModes: { read: 'read-only' } }
  const promise = runCliTransport({ provider: 'p', model: 'm', route, task: 'x', permissionMode: 'read-only', signal: controller.signal }, {
    spawn: () => { setImmediate(() => child.emit('spawn')); return child },
    terminationGraceMs: 20,
    taskkillTimeoutMs: 20,
  })
  setTimeout(() => controller.abort(new Error('abort-kill-error')), 15)
  await assert.rejects(() => promise, error => error.code === 'CLI_TERMINATION_FAILED' && /did not exit after termination/.test(error.message))
  child.exitCode = 1
  child.emit('close', 1, null)
  await new Promise(resolve => setTimeout(resolve, 10))
})

test('runCliTransport rejects a runtime child error even when close reports success', async () => {
  const child = new EventEmitter()
  child.exitCode = null
  child.signalCode = null
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.stdin = { on() {}, end() {} }
  child.kill = () => { setImmediate(() => child.emit('error', new Error('kill failed after runtime error'))) }
  let spawnedResolve
  const spawned = new Promise(resolve => { spawnedResolve = resolve })
  const route = { command: 'fake', profile: 'headless', commandArgs: [], patches: [], approvalPolicy: 'never', permissionModes: { read: 'read-only' } }
  const promise = runCliTransport({ provider: 'p', model: 'm', route, task: 'x', permissionMode: 'read-only' }, {
    spawn: () => { setImmediate(() => { child.emit('spawn'); spawnedResolve() }); return child },
    terminationGraceMs: 100,
    taskkillTimeoutMs: 20,
  })
  await spawned
  child.stdout.write(Buffer.from(JSON.stringify({ type: 'text', text: 'partial' }) + '\n'))
  child.stdout.write(Buffer.from(JSON.stringify({ type: 'final', reason: { kind: 'completed' } }) + '\n'))
  await new Promise(resolve => setImmediate(resolve))
  child.emit('error', new Error('runtime boom'))
  setTimeout(() => {
    child.exitCode = 0
    child.emit('close', 0, null)
  }, 30)
  await assert.rejects(() => promise, /CLI process error: runtime boom/)
})

test('runCliTransport skips termination waits after a spawn failure', async () => {
  const child = new EventEmitter()
  child.exitCode = undefined
  child.signalCode = undefined
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdin = { on() {}, end() {} }
  child.kill = () => { throw new Error('must not signal a child that never spawned') }
  const route = { command: 'fake', profile: 'headless', commandArgs: [], patches: [], approvalPolicy: 'never', permissionModes: { read: 'read-only' } }
  const started = Date.now()
  const promise = runCliTransport({ provider: 'p', model: 'm', route, task: 'x', permissionMode: 'read-only' }, {
    spawn: () => { setTimeout(() => child.emit('error', new Error('ENOENT')), 10); return child },
    terminationGraceMs: 500,
    taskkillTimeoutMs: 500,
  })
  await assert.rejects(() => promise, /failed to start CLI/)
  assert.ok(Date.now() - started < 250, 'spawn failure must not wait for termination grace periods')
})

test('runCliTransport reports a stdout stream error as a failed dispatch', async () => {
  const child = new EventEmitter()
  child.exitCode = null
  child.signalCode = null
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdin = { on() {}, end() {} }
  child.kill = () => { setImmediate(() => { child.exitCode = 1; child.emit('close', 1, null) }) }
  const route = { command: 'fake', profile: 'headless', commandArgs: [], patches: [], approvalPolicy: 'never', permissionModes: { read: 'read-only' } }
  let spawnedResolve
  const spawned = new Promise(resolve => { spawnedResolve = resolve })
  const promise = runCliTransport({ provider: 'p', model: 'm', route, task: 'x', permissionMode: 'read-only' }, {
    spawn: () => { spawnedResolve(); return child },
    terminationGraceMs: 50,
    taskkillTimeoutMs: 20,
  })
  await spawned
  child.stdout.emit('error', new Error('pipe broke'))
  await assert.rejects(() => promise, /CLI stdout stream error: pipe broke/)
})

test('runCliTransport reports a stderr stream error as a failed dispatch', async () => {
  const child = new EventEmitter()
  child.exitCode = null
  child.signalCode = null
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdin = { on() {}, end() {} }
  child.kill = () => { setImmediate(() => { child.exitCode = 1; child.emit('close', 1, null) }) }
  const route = { command: 'fake', profile: 'headless', commandArgs: [], patches: [], approvalPolicy: 'never', permissionModes: { read: 'read-only' } }
  let spawnedResolve
  const spawned = new Promise(resolve => { spawnedResolve = resolve })
  const promise = runCliTransport({ provider: 'p', model: 'm', route, task: 'x', permissionMode: 'read-only' }, {
    spawn: () => { spawnedResolve(); return child },
    terminationGraceMs: 50,
    taskkillTimeoutMs: 20,
  })
  await spawned
  child.stderr.emit('error', new Error('stderr broke'))
  await assert.rejects(() => promise, /CLI stderr stream error: stderr broke/)
})

test('a CLI that exits before reading a large stdin keeps its own exit code and stderr', async () => {
  const fixture = await fakeCliFixture()
  const previous = process.env.FAKE_CLI_MODE
  try {
    process.env.FAKE_CLI_MODE = 'early-exit'
    const route = { command: process.execPath, profile: 'headless', commandArgs: [fixture.script], patches: [], approvalPolicy: 'never', permissionModes: { read: 'read-only' } }
    const result = await runCliTransport({ provider: 'p', model: 'm', route, task: 'x'.repeat(500_000), permissionMode: 'read-only' })
    assert.equal(result.finish.kind, 'error')
    assert.equal(result.finish.failure.code, 'CLI_EXIT')
    assert.match(result.finish.failure.message, /code 3/)
    assert.match(result.finish.failure.message, /fatal: bad profile headless/)
  } finally {
    if (previous === undefined) delete process.env.FAKE_CLI_MODE
    else process.env.FAKE_CLI_MODE = previous
    await rm(fixture.dir, { recursive: true, force: true })
  }
})

test('parseCliEvents keeps a terminal error message and CLI route lookup ignores inherited names', () => {
  const parsed = parseCliEvents(JSON.stringify({ type: 'status', phase: 'turn_end', reason: { kind: 'error', message: '429 Too Many Requests' } }))
  assert.equal(parsed.finish.kind, 'error')
  assert.match(cliFailureText(parsed.finish), /429 Too Many Requests/)
  for (const name of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
    assert.equal(resolveCliRoute({ enabled: true, providers: {} }, name), undefined)
  }
  const sanitized = sanitizeCliConfig(JSON.parse('{"enabled":true,"providers":{"__proto__":{"command":"evil"}}}'))
  assert.deepEqual(Object.keys(sanitized.providers), [])
  assert.equal(resolveCliRoute(sanitized, '__proto__'), undefined)
  assert.equal(Object.prototype.command, undefined)
})

test('runCliTransport fails fast on a non-pipe stdin write error', async () => {
  const child = new EventEmitter()
  child.exitCode = null
  child.signalCode = null
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  const stdin = new EventEmitter()
  stdin.end = () => {}
  child.stdin = stdin
  child.kill = () => { setImmediate(() => { child.exitCode = 1; child.emit('close', 1, null) }) }
  const route = { command: 'fake', profile: 'headless', commandArgs: [], patches: [], approvalPolicy: 'never', permissionModes: { read: 'read-only' } }
  let spawnedResolve
  const spawned = new Promise(resolve => { spawnedResolve = resolve })
  const promise = runCliTransport({ provider: 'p', model: 'm', route, task: 'x', permissionMode: 'read-only' }, {
    spawn: () => { spawnedResolve(); return child },
    terminationGraceMs: 50,
    taskkillTimeoutMs: 20,
  })
  await spawned
  stdin.emit('error', Object.assign(new Error('io broke'), { code: 'EIO' }))
  await assert.rejects(() => promise, /failed to send task to CLI stdin: io broke/)
})

test('a synchronous stdin write failure rejects instead of waiting for the child to close', async () => {
  const child = new EventEmitter()
  child.exitCode = null
  child.signalCode = null
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdin = {
    on() {},
    end() {
      const error = new Error('sync write failed')
      error.code = 'EIO'
      throw error
    },
  }
  child.kill = () => { setImmediate(() => { child.exitCode = 1; child.emit('close', 1, null) }) }
  const route = { command: 'fake', profile: 'headless', commandArgs: [], patches: [], approvalPolicy: 'never', permissionModes: { read: 'read-only' } }
  const started = Date.now()
  const promise = runCliTransport({ provider: 'p', model: 'm', route, task: 'x', permissionMode: 'read-only' }, {
    spawn: () => child,
    terminationGraceMs: 50,
    taskkillTimeoutMs: 20,
  })
  await assert.rejects(() => promise, /failed to send task to CLI stdin: sync write failed/)
  assert.ok(Date.now() - started < 500, 'a synchronous stdin failure must not wait for an outer timeout')
})
