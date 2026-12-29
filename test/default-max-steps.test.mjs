import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { dispatchModelTool } from '../index.js'

// Source-level regression: exercising eight rounds would require a fake host/model.
// Keep this check independent of mocked model responses and real provider access.
test('omitted max_steps uses the eight-round default', async () => {
  const source = await readFile(new URL('../index.js', import.meta.url), 'utf8')
  assert.match(source, /^const DEFAULT_MAX_STEPS = 8\s*$/m)
  assert.match(source, /const maxSteps = optionalInteger\(args\?\.max_steps, 'max_steps', 1, DEFAULT_MAX_STEPS\) \?\? DEFAULT_MAX_STEPS/)
})

test('max_steps schema describes default 8 and caps it at 8', () => {
  const tool = dispatchModelTool()
  const schema = tool.parameters.properties.max_steps
  assert.match(schema.description, /\bdefault 8\b/)
  assert.equal(schema.minimum, 1)
  assert.equal(schema.maximum, 8)
})
