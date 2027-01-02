import { test } from 'node:test'
import assert from 'node:assert/strict'

import { apply } from '../index.js'

/** 收集 apply 注册出来的完整工具对象。 */
function collectTools() {
  const tools = []
  const ctx = {
    tools: {
      register(tool) {
        tools.push(tool)
        return () => {}
      },
      schemas: () => [],
    },
    effect: (fn) => fn(),
    logger: { info() {} },
  }
  apply(ctx, {})
  return tools
}

/** 深度遍历 schema，找出 `type` 为数组的节点，以及 oneOf 旁边挂着的兄弟关键字。 */
const ONE_OF_SIBLINGS = ['properties', 'additionalProperties', 'required', 'items', 'enum']
function typeArrays(node, path = '$', found = []) {
  if (node === null || typeof node !== 'object') return found
  if (Array.isArray(node)) {
    node.forEach((item, index) => typeArrays(item, `${path}[${index}]`, found))
    return found
  }
  if (Array.isArray(node.type)) found.push(`${path}.type`)
  if (Array.isArray(node.oneOf)) {
    for (const key of ONE_OF_SIBLINGS) {
      if (key in node) found.push(`${path}.${key}（不能与 oneOf 同级）`)
    }
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'type' && Array.isArray(value)) continue
    typeArrays(value, `${path}.${key}`, found)
  }
  return found
}

test('工具 schema 不使用 type 数组（宿主校验器只接受单一 type 字符串）', () => {
  const tools = collectTools()
  assert.ok(tools.length >= 4)
  const offenders = []
  const checked = []
  for (const tool of tools) {
    for (const [key, schema] of Object.entries({
      parameters: tool.parameters,
      'output.schema': tool.output?.schema,
    })) {
      assert.ok(schema !== undefined, `${tool.name}.${key} must exist`)
      checked.push(`${tool.name}.${key}`)
      for (const hit of typeArrays(schema, `${tool.name}.${key}`)) offenders.push(hit)
    }
  }
  assert.ok(checked.length >= 8, `expected the parameter and output schemas of all tools to be checked, got ${checked.length}`)
  assert.deepEqual(offenders, [], `这些位置还在用 type 数组：\n${offenders.join('\n')}`)
})
