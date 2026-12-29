// 票 06 验收：read / write / full 三种工具预设各自解析出只读组、读写组、全量组。
// 只从 resolveDispatchTools 的公开返回值断言，不碰内部表。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolveDispatchTools } from '../../index.js'

const visibleNames = [
  'read',
  'grep',
  'glob',
  'web_fetch',
  'job_list',
  'job_output',
  'write',
  'edit',
  'bash',
  'pwsh',
  'job_kill',
  'custom',
  'run_code',
  'dispatch_model',
]
const schemas = visibleNames.map(name => ({ name }))
const ctx = { tools: { schemas: () => schemas } }
const exec = {}
const select = spec => resolveDispatchTools(ctx, exec, spec, { allow: [] })

test('read preset resolves the read-only group and withholds every write tool', () => {
  const read = select('read')
  assert.deepEqual(read.label, 'read')
  assert.deepEqual(read.names, ['read', 'grep', 'glob', 'web_fetch', 'job_list', 'job_output'])
  for (const name of ['write', 'edit', 'bash', 'pwsh', 'job_kill', 'custom']) {
    assert.ok(!read.names.includes(name), `read preset must not admit ${name}`)
  }
  assert.ok(read.missing.includes('glob_list'), 'preset names this session does not expose are reported missing')
  assert.ok(read.missing.every(name => !['write', 'edit', 'bash', 'pwsh', 'job_kill', 'custom'].includes(name)))
  assert.deepEqual(read.schemas, read.names.map(name => ({ name })))
})

test('write preset resolves the read group plus the write group', () => {
  const write = select('write')
  assert.deepEqual(write.label, 'write')
  assert.deepEqual(write.names, [
    'read',
    'grep',
    'glob',
    'web_fetch',
    'job_list',
    'job_output',
    'write',
    'edit',
    'bash',
    'pwsh',
    'job_kill',
  ])
  assert.ok(!write.names.includes('custom'), 'write preset must not admit tools outside both groups')
  assert.ok(!write.names.includes('run_code'), 'write preset must never admit run_code')
  assert.ok(!write.names.includes('dispatch_model'), 'write preset must never admit dispatch_model')
})

test('full preset resolves every visible tool except the forbidden dispatch tools and run_code', () => {
  const full = select('full')
  assert.deepEqual(full.label, 'full')
  assert.deepEqual(full.names, [
    'read',
    'grep',
    'glob',
    'web_fetch',
    'job_list',
    'job_output',
    'write',
    'edit',
    'bash',
    'pwsh',
    'job_kill',
    'custom',
  ])
  assert.ok(!full.names.includes('run_code'))
  assert.ok(!full.names.includes('dispatch_model'))
  assert.deepEqual(full.schemas, full.names.map(name => ({ name })))
})