import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { dispatchModelTool } from '../index.js'
import { createPoolState } from '../pool.js'
import { writeStore } from '../store.js'

/** Plugin-owned route: no pool throttle or jobs service is involved. */
const configurable = () => [{ provider: 'wb1', settingsNs: 'dsh-connect-workbuddy' }]

async function withStore(run) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-dispatch-reporting-'))
  const previous = process.env.DSH_DISPATCH_STORE
  process.env.DSH_DISPATCH_STORE = join(dir, 'store.json')
  try {
    await writeStore({ pool: [{ provider: 'wb1', model: 'm-1' }] })
    await run()
  } finally {
    if (previous === undefined) delete process.env.DSH_DISPATCH_STORE
    else process.env.DSH_DISPATCH_STORE = previous
    await rm(dir, { recursive: true, force: true })
  }
}

const exec = () => ({ signal: new AbortController().signal, agent: { id: 'agent-test' } })

function baseLlm(stream) {
  return {
    listProviders: () => [{ id: 'wb1', name: 'wb1' }],
    listModels: async () => [{ id: 'm-1' }],
    listConfigurableProviders: configurable,
    stream,
  }
}

test('tools missing from the session are reported even when no tool loop can run', async () => {
  await withStore(async () => {
    const requests = []
    const ctx = {
      llm: baseLlm((request) => {
        requests.push(request)
        return (async function* () {
          yield { type: 'text-delta', text: 'plain answer' }
          yield { type: 'finish', reason: { kind: 'ok' } }
        })()
      }),
      tools: { schemas: () => [{ name: 'read' }] },
    }
    const tool = dispatchModelTool(ctx, createPoolState([{ provider: 'wb1', model: 'm-1' }]))
    const value = await tool.execute(
      { provider: 'wb1', model: 'm-1', prompt: 'hi', tools: ['ghost'] },
      exec(),
    )
    assert.equal(value.reply, 'plain answer')
    assert.deepEqual(value.tools_missing, ['ghost'])
    assert.equal(value.tools_used, undefined)
    assert.equal(value.steps, undefined)
    assert.equal(requests.length, 1)
    assert.equal(requests[0].tools, undefined)
  })
})

test('tool_calls counts admitted calls, not calls the model was refused', async () => {
  await withStore(async () => {
    let round = 0
    const executed = []
    const ctx = {
      llm: baseLlm(() => {
        round += 1
        const current = round
        return (async function* () {
          if (current === 1) {
            yield { type: 'tool-call-delta', index: 0, id: 'call-1', name: 'read', argumentsDelta: '{}' }
            yield { type: 'tool-call-delta', index: 1, id: 'call-2', name: 'evil', argumentsDelta: '{}' }
            yield { type: 'finish', reason: { kind: 'tool-call' } }
            return
          }
          yield { type: 'text-delta', text: 'done' }
          yield { type: 'finish', reason: { kind: 'ok' } }
        })()
      }),
      tools: {
        schemas: () => [{ name: 'read' }],
        async execute({ calls }) {
          executed.push(...calls.map(call => call.name))
          return {
            results: calls.map(call => ({
              callId: call.id,
              result: { content: [{ type: 'text', text: 'ok' }], isError: false },
            })),
          }
        },
      },
    }
    const tool = dispatchModelTool(ctx, createPoolState([{ provider: 'wb1', model: 'm-1' }]))
    const value = await tool.execute(
      { provider: 'wb1', model: 'm-1', prompt: 'go', tools: ['read'], max_steps: 3 },
      exec(),
    )
    assert.equal(value.reply, 'done')
    assert.deepEqual(executed, ['read'])
    assert.equal(value.tool_calls, 1)
    assert.equal(value.steps, 2)
    assert.equal(round, 2)
  })
})

test('dispatch fails closed when the pool settings cannot be read', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-dispatch-unreadable-'))
  const previous = process.env.DSH_DISPATCH_STORE
  const storeDir = join(dir, 'store.json')
  await mkdir(storeDir)
  process.env.DSH_DISPATCH_STORE = storeDir
  try {
    const requests = []
    const ctx = {
      llm: baseLlm((request) => {
        requests.push(request)
        return (async function* () {
          yield { type: 'text-delta', text: 'never' }
          yield { type: 'finish', reason: { kind: 'ok' } }
        })()
      }),
      tools: { schemas: () => [{ name: 'read' }, { name: 'pwsh' }] },
    }
    const tool = dispatchModelTool(ctx, createPoolState([{ provider: 'wb1', model: 'm-1' }]))
    // The stored allowlist may cap tools; when the store cannot be read that
    // cap is unknown, so neither an allowed-looking request nor an explicit
    // out-of-allowlist one may run.
    await assert.rejects(
      tool.execute({ provider: 'wb1', model: 'm-1', prompt: 'hi', tools: ['read'] }, exec()),
      /cannot read the model-pool settings/,
    )
    await assert.rejects(
      tool.execute({ provider: 'wb1', model: 'm-1', prompt: 'hi', tools: ['pwsh'] }, exec()),
      /cannot read the model-pool settings/,
    )
    assert.equal(requests.length, 0)
    assert.deepEqual(await readdir(dir), ['store.json'])
  } finally {
    if (previous === undefined) delete process.env.DSH_DISPATCH_STORE
    else process.env.DSH_DISPATCH_STORE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('dispatches started in the same millisecond get distinct fallback session ids', async () => {
  await withStore(async () => {
    const sessions = []
    const ctx = {
      llm: baseLlm((request) => {
        sessions.push(request.sessionId)
        return (async function* () {
          yield { type: 'text-delta', text: 'ok' }
          yield { type: 'finish', reason: { kind: 'ok' } }
        })()
      }),
      tools: { schemas: () => [] },
    }
    const tool = dispatchModelTool(ctx, createPoolState([{ provider: 'wb1', model: 'm-1' }]))
    const realNow = Date.now
    Date.now = () => 1_700_000_000_000
    try {
      await Promise.all([
        tool.execute({ provider: 'wb1', model: 'm-1', prompt: 'a' }, exec()),
        tool.execute({ provider: 'wb1', model: 'm-1', prompt: 'b' }, exec()),
      ])
    } finally {
      Date.now = realNow
    }
    assert.equal(sessions.length, 2)
    assert.match(sessions[0], /^dispatch-/)
    assert.notEqual(sessions[0], sessions[1])
  })
})
