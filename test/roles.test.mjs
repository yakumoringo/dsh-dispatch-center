/**
 * 默认角色分配：lib/roles.js 的清洗与校验、store 持久化、/api/roles、
 * dispatch_model 的 role 参数，以及 agent/pre-step 的角色表注入。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply, dispatchModelTool } from '../index.js'
import { createPoolState } from '../pool.js'
import { readStore, writeStore } from '../store.js'
import { startUiServer } from '../ui/server.js'
import { applyRoleToMessages, findRole, renderRoleRoster, ROLE_LIMITS, roleTaskPrefix, sanitizeRoles, validateRoles } from '../lib/roles.js'

async function withStore(run) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-dispatch-roles-'))
  const previous = process.env.DSH_DISPATCH_STORE
  process.env.DSH_DISPATCH_STORE = join(dir, 'store.json')
  try {
    await run()
  } finally {
    if (previous === undefined) delete process.env.DSH_DISPATCH_STORE
    else process.env.DSH_DISPATCH_STORE = previous
    await rm(dir, { recursive: true, force: true })
  }
}

const role = { name: '代码审查', duty: '审查改动', prompt: '先读改动再下结论', provider: 'p1', model: 'm1' }

test('sanitizeRoles drops unaddressable rows, dedupes names and clamps lengths', () => {
  const longPrompt = 'x'.repeat(ROLE_LIMITS.prompt + 50)
  const cleaned = sanitizeRoles([
    { name: '  审查  ', duty: ' a ', prompt: longPrompt, provider: ' p1 ', model: ' m1 ', extra: 'drop' },
    { name: '审查', duty: 'second', provider: 'p2', model: 'm2' },
    { name: '', provider: 'p1', model: 'm1' },
    { name: 'no-model', provider: 'p1' },
    null,
    'text',
  ])
  assert.equal(cleaned.length, 1)
  assert.equal(cleaned[0].name, '审查')
  assert.equal(cleaned[0].provider, 'p1')
  assert.equal(cleaned[0].model, 'm1')
  assert.equal(cleaned[0].prompt.length, ROLE_LIMITS.prompt)
  assert.deepEqual(Object.keys(cleaned[0]), ['name', 'duty', 'prompt', 'provider', 'model'])
  assert.deepEqual(sanitizeRoles(undefined), [])
  assert.equal(sanitizeRoles(Array.from({ length: 60 }, (_, i) => ({ name: 'r' + i, provider: 'p', model: 'm' }))).length, ROLE_LIMITS.count)
})

test('validateRoles rejects missing fields, over-long text and duplicate names', () => {
  assert.equal(validateRoles('x').ok, false)
  assert.deepEqual(validateRoles([]), { ok: true, roles: [] })
  const checks = [
    [[{ provider: 'p', model: 'm' }], /name must be a non-empty string/],
    [[{ name: 'x'.repeat(41), provider: 'p', model: 'm' }], /name must be at most 40/],
    [[{ name: 'a', provider: 'p', model: 'm', duty: 'x'.repeat(501) }], /duty must be at most 500/],
    [[{ name: 'a', provider: 'p', model: 'm', prompt: 5 }], /prompt must be a string/],
    [[{ name: 'a', provider: ' ', model: 'm' }], /provider must be a non-empty string/],
    [[{ name: 'a', provider: 'p'.repeat(201), model: 'm' }], /provider must be at most 200/],
    [[{ name: 'a', provider: 'p', model: 'm'.repeat(201) }], /model must be at most 200/],
    [[{ name: 'a', provider: 'p' }], /model must be a non-empty string/],
    [[{ name: 'a', provider: 'p', model: 'm' }, { name: 'a', provider: 'q', model: 'n' }], /duplicate role name "a"/],
  ]
  for (const [roles, pattern] of checks) {
    const result = validateRoles(roles)
    assert.equal(result.ok, false)
    assert.match(result.error, pattern)
  }
  const good = validateRoles([{ name: ' a ', duty: undefined, provider: ' p ', model: ' m ' }])
  assert.equal(good.ok, true)
  assert.deepEqual(good.roles, [{ name: 'a', duty: '', prompt: '', provider: 'p', model: 'm' }])
  const boundary = validateRoles([{ name: 'a', provider: 'p'.repeat(200), model: 'm'.repeat(200) }])
  assert.equal(boundary.ok, true, '200-character bindings are kept intact')
  assert.equal(boundary.roles[0].provider.length, 200)
  assert.equal(boundary.roles[0].model.length, 200)
})

test('store round-trips roles and an old store without the field reads as []', async () => {
  await withStore(async () => {
    assert.deepEqual((await readStore()).roles, [])
    await writeStore({ roles: [role] })
    assert.deepEqual((await readStore()).roles, [role])
    // A write to another field must not drop the roles table.
    await writeStore({ ui: { autoOpen: false } })
    assert.deepEqual((await readStore()).roles, [role])
  })
})

test('PUT /api/roles replaces the table, rejects a duplicate name with 400 and leaves the store alone', async () => {
  await withStore(async () => {
    const store = {
      read: () => readStore(),
      write: patch => writeStore(patch),
      updateNote: async () => readStore(),
      updatePricing: async () => readStore(),
      updateSpeed: async () => readStore(),
      updateRouteOwner: async () => readStore(),
    }
    const server = await startUiServer({
      store, state: { entries: [] }, catalog: async () => ({ providers: [] }), preferredPort: 0,
    })
    try {
      const html = await (await fetch(server.url)).text()
      const token = /const TOKEN = '([0-9a-f]+)'/.exec(html)[1]
      const headers = { 'content-type': 'application/json', 'x-dispatch-token': token }
      const put = roles => fetch(new URL('/api/roles', server.url), { method: 'PUT', headers, body: JSON.stringify({ roles }) })
      const trimmed = { ...role, name: '审查' }
      const saved = await put([{ ...role, name: ' 审查 ' }])
      assert.equal(saved.status, 200)
      assert.deepEqual((await saved.json()).roles, [trimmed])
      assert.deepEqual((await readStore()).roles, [trimmed])
      const state = await (await fetch(new URL('/api/state', server.url), { headers })).json()
      assert.deepEqual(state.roles, [trimmed])
      const listed = await (await fetch(new URL('/api/roles', server.url), { headers })).json()
      assert.deepEqual(listed.roles, [trimmed])
      const duplicate = await put([trimmed, { ...trimmed, provider: 'p2' }])
      assert.equal(duplicate.status, 400)
      assert.match((await duplicate.json()).error, /duplicate role name/)
      assert.deepEqual((await readStore()).roles, [trimmed], 'a rejected PUT must not touch the store')
      const cleared = await put([])
      assert.equal(cleared.status, 200)
      assert.deepEqual((await readStore()).roles, [])
    } finally {
      await server.close()
    }
  })
})

test('renderRoleRoster is empty for no roles, carries the prompt, and truncates at the cap', () => {
  assert.equal(renderRoleRoster([]), '')
  const text = renderRoleRoster([role])
  assert.match(text, /^<default-roles>/)
  assert.match(text, /<\/default-roles>$/)
  assert.match(text, /角色名: 代码审查/)
  assert.match(text, /职责: 审查改动/)
  assert.match(text, /p1\/m1/)
  assert.match(text, /提示词: 先读改动再下结论/)
  const many = Array.from({ length: 20 }, (_, i) => ({ ...role, name: 'r' + i, prompt: 'p'.repeat(900) }))
  const truncated = renderRoleRoster(many)
  assert.ok(truncated.length <= ROLE_LIMITS.roster)
  assert.match(truncated, /已截断 \d+ 个角色/)
})

test('renderRoleRoster never exceeds its character budget, including the truncation notice', () => {
  const full = Array.from({ length: 50 }, (_, i) => ({
    name: 'r' + i,
    duty: 'd'.repeat(500),
    prompt: 'p'.repeat(2000),
    provider: 'p',
    model: 'm',
  }))
  const text = renderRoleRoster(full)
  assert.ok(text.length <= ROLE_LIMITS.roster, `roster length ${text.length} exceeds ${ROLE_LIMITS.roster}`)
  assert.match(text, /^<default-roles>/)
  assert.match(text, /<\/default-roles>$/)
  assert.match(text, /已截断 \d+ 个角色/)
})

test('roleTaskPrefix and applyRoleToMessages prepend duty and prompt to the first user turn only', () => {
  assert.equal(roleTaskPrefix(role), '[角色: 代码审查]\n职责: 审查改动\n提示词: 先读改动再下结论\n\n')
  assert.equal(roleTaskPrefix({ name: 'x', duty: '', prompt: '' }), '[角色: x]\n\n')
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'sys' }] },
    { role: 'user', content: [{ type: 'text', text: 'first' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    { role: 'user', content: [{ type: 'text', text: 'second' }] },
  ]
  const out = applyRoleToMessages(role, messages)
  assert.equal(out[1].content[0].text.startsWith('[角色: 代码审查]'), true)
  assert.match(out[1].content[0].text, /first$/)
  assert.equal(out[3].content[0].text, 'second')
  assert.equal(out[0].content[0].text, 'sys')
})

test('findRole matches the trimmed exact name', () => {
  assert.equal(findRole([role], ' 代码审查 ').name, '代码审查')
  assert.equal(findRole([role], '代码审查2'), undefined)
  assert.equal(findRole([role], ''), undefined)
})

function fakeCtx({ provider = 'p1', model = 'm1', reply = 'ok' } = {}) {
  const requests = []
  const ctx = {
    llm: {
      listProviders: () => [{ id: provider, name: provider }],
      listModels: async () => [{ id: model }],
      listConfigurableProviders: () => [],
      stream(request) {
        requests.push(request)
        return (async function* () {
          yield { type: 'text-delta', text: reply }
          yield { type: 'finish', reason: { kind: 'ok' } }
        })()
      },
    },
  }
  return { ctx, requests }
}

function fakeThrottle() {
  return { view: () => ({ coolingUntil: 0 }), async acquire() { return () => {} }, report() {} }
}

const exec = () => ({ signal: new AbortController().signal, agent: { id: 'agent-test' } })

test('dispatch_model with a role uses its provider/model and prepends its duty and prompt', async () => {
  await withStore(async () => {
    await writeStore({ roles: [role] })
    const { ctx, requests } = fakeCtx()
    const state = createPoolState([{ provider: 'p1', model: 'm1' }])
    const tool = dispatchModelTool(ctx, state, fakeThrottle())
    const value = await tool.execute({ role: '代码审查', prompt: '修一下这个函数' }, exec())
    assert.equal(requests.length, 1)
    const sent = requests[0].messages[0].content[0].text
    assert.ok(sent.startsWith('[角色: 代码审查]\n职责: 审查改动\n提示词: 先读改动再下结论\n\n'))
    assert.match(sent, /修一下这个函数$/)
    assert.equal(value.provider, 'p1')
    assert.equal(value.model, 'm1')
    assert.equal(value.role, '代码审查')
    // Repeating the role's own pair is accepted; the role still decides.
    await tool.execute({ role: '代码审查', provider: 'p1', model: 'm1', prompt: 'hi' }, exec())
    assert.equal(requests.length, 2)
    await assert.rejects(tool.execute({ role: '代码审查', model: 'other', prompt: 'hi' }, exec()), /conflicting explicit model/)
    await assert.rejects(tool.execute({ role: '代码审查', provider: 'p9', model: 'm1', prompt: 'hi' }, exec()), /conflicting explicit provider/)
    // Padded copies of the role's own pair are normalized rather than sent raw.
    await tool.execute({ role: '代码审查', provider: ' p1 ', model: ' m1 ', prompt: 'hi' }, exec())
    assert.equal(requests.length, 3)
    // A role dispatch with no user turn would silently lose its duty and prompt.
    await assert.rejects(
      tool.execute({ role: '代码审查', messages: [{ role: 'assistant', content: 'hello' }] }, exec()),
      /needs at least one user turn/,
    )
    assert.equal(requests.length, 3)
  })
})

test('dispatch_model trims explicit provider and model ids before matching the pool', async () => {
  await withStore(async () => {
    const { ctx, requests } = fakeCtx()
    const state = createPoolState([{ provider: 'p1', model: 'm1' }])
    const tool = dispatchModelTool(ctx, state, fakeThrottle())
    const value = await tool.execute({ provider: ' p1 ', model: ' m1 ', prompt: 'hi' }, exec())
    assert.equal(value.provider, 'p1')
    assert.equal(value.model, 'm1')
    assert.equal(requests.length, 1)
  })
})

test('dispatch_model with a role prepends to the first user turn of a conversation', async () => {
  await withStore(async () => {
    await writeStore({ roles: [role] })
    const { ctx, requests } = fakeCtx()
    const state = createPoolState([{ provider: 'p1', model: 'm1' }])
    const tool = dispatchModelTool(ctx, state, fakeThrottle())
    await tool.execute({
      role: '代码审查',
      messages: [
        { role: 'user', content: '先看第一处' },
        { role: 'assistant', content: '收到' },
        { role: 'user', content: '再看第二处' },
      ],
    }, exec())
    const sentMessages = requests[0].messages
    assert.match(sentMessages.find(m => m.role === 'user').content[0].text, /^\[角色: 代码审查\]/)
    const lastUser = sentMessages.filter(m => m.role === 'user').at(-1)
    assert.equal(lastUser.content[0].text, '再看第二处')
  })
})

test('an unknown role is refused with the available role names, and no model with no role is refused', async () => {
  await withStore(async () => {
    await writeStore({ roles: [role] })
    const { ctx } = fakeCtx()
    const state = createPoolState([{ provider: 'p1', model: 'm1' }])
    const tool = dispatchModelTool(ctx, state, fakeThrottle())
    await assert.rejects(tool.execute({ role: '不存在', prompt: 'hi' }, exec()), /unknown role "不存在"; available roles: 代码审查/)
    await assert.rejects(tool.execute({ prompt: 'hi' }, exec()), /argument "model" must be a non-empty string \(or pass "role"\)/)
  })
})

test('a role whose station is disabled in the pool is refused by the existing enabled-target guard', async () => {
  await withStore(async () => {
    await writeStore({ roles: [role] })
    const { ctx } = fakeCtx()
    const state = createPoolState([{ provider: 'p1', model: 'm1', enabled: false }])
    const tool = dispatchModelTool(ctx, state, fakeThrottle())
    await assert.rejects(tool.execute({ role: '代码审查', prompt: 'hi' }, exec()), /is not enabled in the 号池 settings/)
  })
})

test('the roster is injected once per change on agent/pre-step and stops when roles are cleared', async () => {
  await withStore(async () => {
    await writeStore({ roles: [role] })
    const listeners = []
    const host = {
      effect(setup) { const cleanup = setup(); return cleanup },
      on(name, listener) { listeners.push({ name, listener }); return () => {} },
      tools: { register: () => () => {} },
      llm: { listProviders: () => [] },
    }
    await apply(host, { ui: false })
    const preStep = listeners.find(item => item.name === 'agent/pre-step')
    assert.ok(preStep, 'agent/pre-step listener must be registered')
    const agent = { id: 'a1' }
    const next = async () => ({ kind: 'enter', messages: [] })
    const first = await preStep.listener({ agent, signal: { aborted: false } }, next)
    assert.equal(first.messages.length, 1)
    assert.equal(first.messages[0].role, 'user')
    assert.equal(first.messages[0].source.kind, 'dispatch-roles')
    assert.match(first.messages[0].content[0].text, /<default-roles>[\s\S]*角色名: 代码审查/)
    const repeat = await preStep.listener({ agent, signal: { aborted: false } }, next)
    assert.equal(repeat.messages.length, 0, 'unchanged roster must not be injected again')
    await writeStore({ roles: [{ ...role, name: '新角色' }] })
    const changed = await preStep.listener({ agent, signal: { aborted: false } }, next)
    assert.equal(changed.messages.length, 1)
    assert.match(changed.messages[0].content[0].text, /角色名: 新角色/)
    await writeStore({ roles: [] })
    const cleared = await preStep.listener({ agent, signal: { aborted: false } }, next)
    assert.equal(cleared.messages.length, 0, 'an empty table injects nothing')
  })
})
