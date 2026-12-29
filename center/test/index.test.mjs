import { test } from 'node:test'
import assert from 'node:assert/strict'

import { apply, inject, name } from '../index.js'

function makeContext(registered) {
  return {
    tools: {
      register(tool, label) {
        registered.push({ name: tool.name, label })
        return () => {}
      },
      schemas: () => [{ name: 'read' }, { name: 'grep' }],
    },
    effect(fn) {
      return fn()
    },
    logger: { info() {} },
  }
}

test('apply 依次注册 center_prepare、center_validate、center_record 与 center_status', () => {
  const registered = []
  apply(makeContext(registered), {})

  assert.equal(name, 'dsh-dispatch-center')
  assert.deepEqual(
    registered.map((entry) => entry.name),
    ['center_prepare', 'center_validate', 'center_record', 'center_status'],
  )
  assert.match(registered[1].label, /center_validate/)
  assert.match(registered[2].label, /center_record/)
  assert.match(registered[3].label, /center_status/)
})

test('必须声明 tools 依赖，否则预设子树激活即失败', () => {
  // 真实宿主里未 inject 就读 ctx.tools 会抛
  // `cannot get property "tools" without inject`，预设被判 broken。
  assert.ok(inject.includes('tools'))
})

test('必须声明 llm 依赖，否则能力清单无法读取路由归属', () => {
  assert.ok(inject.includes('llm'))
})

test('tools 服务未就绪时只记日志、不注册任何工具', () => {
  const logs = []
  const ctx = {
    logger: { info: (message) => logs.push(message) },
    effect() {
      throw new Error('没有工具可注册时不应进入 effect')
    },
  }

  apply(ctx, {})

  assert.equal(logs.length, 1)
  assert.match(logs[0], /tools unavailable/)
})