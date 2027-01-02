import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  CENTER_CONCURRENCY,
  collectCapability,
  SPEED_STALE_MS,
  formatSpeedEntry,
  isSpeedStale,
  renderCapabilityMarkdown,
  renderCommanderMarkdown,
  resolveSessionModel,
} from '../lib/capability.js'

const NOW = new Date('2026-12-11T06:00:00Z')
const FRESH_AT = new Date(NOW.getTime() - 60_000).toISOString()

function sample(ms, at) {
  return { ms, at }
}

test('采样时间在 24 小时内算新鲜，超过 24 小时算陈旧', () => {
  assert.equal(SPEED_STALE_MS, 24 * 60 * 60 * 1000)
  assert.equal(isSpeedStale({ at: new Date(NOW.getTime() - SPEED_STALE_MS).toISOString() }, NOW), false)
  assert.equal(isSpeedStale({ at: new Date(NOW.getTime() - SPEED_STALE_MS - 1).toISOString() }, NOW), true)
  assert.equal(isSpeedStale({}, NOW), false)
  assert.equal(isSpeedStale({ at: '不是时间' }, NOW), false)
})

test('速度条目同时给出原值、毫秒与采样时间', () => {
  const text = formatSpeedEntry(sample(1234, FRESH_AT), NOW)
  assert.match(text, /1234/)
  assert.match(text, /ms/)
  assert.match(text, /2026-12-11T05:59:00\.000Z/)
  assert.match(text, /新鲜/)
})

test('超过 24 小时的速度条目标注陈旧', () => {
  const staleAt = new Date(NOW.getTime() - SPEED_STALE_MS - 1).toISOString()
  const text = formatSpeedEntry(sample(4321, staleAt), NOW)
  assert.match(text, /4321/)
  assert.match(text, /陈旧/)
})

function storeFixture() {
  const key = 'deepseek-official/deepseek-v4'
  return {
    pool: [
      { provider: 'deepseek-official', model: 'deepseek-v4', enabled: true },
      { provider: 'kimi', model: 'kimi-k2', enabled: true },
    ],
    pricing: { [key]: 5, 'kimi/kimi-k2': 3 },
    speed: {
      [key]: sample(1234, FRESH_AT),
      'kimi/kimi-k2': sample(4321, new Date(NOW.getTime() - SPEED_STALE_MS - 1).toISOString()),
    },
    throttle: { concurrency: 2, rpm: 30, cooldownMs: 60_000, maxCooldownMs: 900_000 },
    toolAllow: [],
  }
}

test('能力清单列出路由的星级、速度原值与采样时间', () => {
  const markdown = renderCapabilityMarkdown({
    now: NOW,
    store: storeFixture(),
    owners: { 'deepseek-official/deepseek-v4': 'pool', 'kimi/kimi-k2': 'pool' },
    toolGroups: [{ label: 'read 组', names: ['read', 'grep'] }],
    sessionModel: null,
    excluded: [],
  })

  assert.match(markdown, /# 能力清单/)
  assert.match(markdown, /\| deepseek-official\/deepseek-v4 \| 5 星 \|/)
  assert.match(markdown, /1234 ms/)
  assert.match(markdown, /2026-12-11T05:59:00\.000Z/)
  assert.match(markdown, /4321 ms/)
  assert.match(markdown, /陈旧/)
})

test('调度约束段四项齐全', () => {
  const markdown = renderCapabilityMarkdown({
    now: NOW,
    store: storeFixture(),
    toolGroups: [],
    sessionModel: null,
  })

  assert.match(markdown, new RegExp(`中心自身并发上限[：:]\\s*${CENTER_CONCURRENCY}`))
  assert.match(markdown, /站点限流并发[：:]\s*2/)
  assert.match(markdown, /每分钟请求数[：:]\s*30/)
  assert.match(markdown, /429 冷却时长[：:]\s*60000 ms/)
  assert.match(markdown, /插件自有路由不计入号池限流/)
})

test('本会话自己的模型不出现在候选路由里', () => {
  const markdown = renderCapabilityMarkdown({
    now: NOW,
    store: storeFixture(),
    toolGroups: [],
    sessionModel: { provider: 'deepseek-official', model: 'deepseek-v4' },
    excluded: ['deepseek-official/deepseek-v4'],
  })

  assert.doesNotMatch(markdown, /\| deepseek-official\/deepseek-v4 \|/)
  assert.match(markdown, /本会话模型不参与派发：deepseek-official\/deepseek-v4/)
  assert.match(markdown, /\| kimi\/kimi-k2 \| 3 星 \|/)
})

test('取不到本会话模型时不剔除并写明', () => {
  const markdown = renderCapabilityMarkdown({
    now: NOW,
    store: storeFixture(),
    toolGroups: [],
    sessionModel: null,
  })

  assert.match(markdown, /未能确定本会话模型，候选未剔除/)
  assert.match(markdown, /\| deepseek-official\/deepseek-v4 \| 5 星 \|/)
})

test('速度数据读取失败时写明原因而不是抛错', () => {
  const markdown = renderCapabilityMarkdown({
    now: NOW,
    store: null,
    storeError: 'Cannot find package dsh-dispatch-center',
    toolGroups: [],
    sessionModel: null,
  })

  assert.match(markdown, /速度\/星级数据不可用：Cannot find package dsh-dispatch-center/)
  assert.match(markdown, /未能解析可见工具/)
})

test('工具分组按解析结果逐组列出', () => {
  const markdown = renderCapabilityMarkdown({
    now: NOW,
    store: storeFixture(),
    toolGroups: [
      { label: 'read 组', names: ['read', 'grep'] },
      { label: 'write 组', names: ['write'] },
    ],
    sessionModel: null,
  })

  assert.match(markdown, /### read 组\nread、grep/)
  assert.match(markdown, /### write 组\nwrite/)
})

test('总指挥文件原样写入目标与约束', () => {
  const markdown = renderCommanderMarkdown({
    goal: '把调度中心的账本建起来',
    constraints: '不要改动 profile；只写账本目录',
    now: NOW,
  })

  assert.match(markdown, /把调度中心的账本建起来/)
  assert.match(markdown, /不要改动 profile；只写账本目录/)
  assert.match(markdown, /# 总指挥/)
})

test('本会话模型先取 model.current，再回退 options，取不到返回 null', () => {
  assert.deepEqual(
    resolveSessionModel({
      agent: { model: { current: () => ({ provider: 'p1', model: 'm1', reasoningEffort: 'high' }) } },
    }),
    { provider: 'p1', model: 'm1' },
  )

  assert.deepEqual(
    resolveSessionModel({ agent: { options: { provider: 'p2', model: 'm2' } } }),
    { provider: 'p2', model: 'm2' },
  )

  assert.equal(resolveSessionModel({ agent: {} }), null)
  assert.equal(resolveSessionModel({}), null)

  assert.deepEqual(
    resolveSessionModel({
      agent: {
        model: {
          current: () => {
            throw new Error('投影未就绪')
          },
        },
        options: { provider: 'p3', model: 'm3' },
      },
    }),
    { provider: 'p3', model: 'm3' },
  )
})

test('collectCapability normalizes malformed and padded pool rows before excluding the session model', async () => {
  const ctx = { tools: { schemas: () => [{ name: 'read' }] }, llm: { listConfigurableProviders: () => [] } }
  const exec = { agent: { model: { current: () => ({ provider: 'kimi', model: 'kimi-k2' }) } } }
  const result = await collectCapability({
    ctx,
    exec,
    now: NOW,
    deps: {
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
      resolveDispatchTools: () => ({ names: ['read'], missing: [] }),
      configurableRoutes: () => [],
      routeOwnerOf: () => ({ owner: 'pool' }),
    },
  })
  assert.deepEqual(result.excluded, ['kimi/kimi-k2'])
  const markdown = renderCapabilityMarkdown(result)
  assert.ok(!markdown.includes('undefined/undefined'), markdown)
  assert.ok(!markdown.includes('/broken'), markdown)
  assert.match(markdown, /本会话模型不参与派发：kimi\/kimi-k2/)
  assert.equal(markdown.split('\n').filter((line) => line.includes('deepseek-official/deepseek-v4')).length, 1)
  assert.equal(markdown.split('\n').filter((line) => line.startsWith('| ') && line.includes('| kimi/kimi-k2 |')).length, 0)
})
