import assert from 'node:assert/strict'
import { test } from 'node:test'
import { extractDsml, looksLikeDsml } from '../lib/dsml.js'

const sample = [
  '<|DSML| calls>',
  '  <|DSML| invoke name="ops_bash">',
  '    <|DSML| parameter name="command">ls -d */</|DSML| parameter>',
  '  </|DSML| invoke>',
  '</|DSML| calls>',
].join('\n')

test('recovers one bash call from DSML text', () => {
  const parsed = extractDsml(sample)
  assert.equal(parsed.calls.length, 1)
  assert.equal(parsed.calls[0].name, 'ops_bash')
  assert.deepEqual(JSON.parse(parsed.calls[0].arguments), { command: 'ls -d */' })
  assert.equal(parsed.text, '')
  assert.equal(parsed.stripped, true)
})

test('recovers the full-width marker variant', () => {
  const wide = sample.replaceAll('|DSML|', '｜DSML｜')
  const parsed = extractDsml(wide)
  assert.equal(parsed.calls.length, 1)
  assert.equal(JSON.parse(parsed.calls[0].arguments).command, 'ls -d */')
})

test('parses JSON-valued parameters and several invokes', () => {
  const text = [
    '<|DSML| calls>',
    '<|DSML| invoke name="first">',
    '<|DSML| parameter name="payload">{"a":1}</|DSML| parameter>',
    '</|DSML| invoke>',
    '<|DSML| invoke name="second">',
    '<|DSML| parameter name="empty"/>',
    '</|DSML| invoke>',
    '</|DSML| calls>',
  ].join('\n')
  const parsed = extractDsml(text)
  assert.equal(parsed.calls.length, 2)
  assert.deepEqual(JSON.parse(parsed.calls[0].arguments), { payload: { a: 1 } })
  assert.deepEqual(JSON.parse(parsed.calls[1].arguments), { empty: '' })
  assert.equal(parsed.calls[0].id, 'dsml-1')
  assert.equal(parsed.calls[1].id, 'dsml-2')
})

test('keeps prose around the markup and drops the protocol tags', () => {
  const text = `先看一下目录。\n${sample}\n共 4 个目录。`
  const parsed = extractDsml(text)
  assert.equal(parsed.text, '先看一下目录。\n共 4 个目录。')
  assert.equal(parsed.calls.length, 1)
})

test('leaves ordinary text untouched', () => {
  assert.equal(looksLikeDsml('hello'), false)
  const parsed = extractDsml('hello world')
  assert.deepEqual(parsed, { text: 'hello world', calls: [], stripped: false })
})

test('ignores extra attributes beside name (observed relay quirk)', () => {
  const text = [
    '<｜DSML｜ calls>',
    '<｜DSML｜ invoke name="ops_inspect_local_file">',
    '<｜DSML｜ parameter name="path" string="3">C:\\AI工作区\\AI中控台\\plugins\\dsh-dispatch\\package.json</｜DSML｜ parameter>',
    '</｜DSML｜ invoke>',
    '</｜DSML｜ calls>',
  ].join('\n')
  const parsed = extractDsml(text)
  assert.equal(parsed.calls.length, 1)
  assert.equal(parsed.calls[0].name, 'ops_inspect_local_file')
  assert.deepEqual(JSON.parse(parsed.calls[0].arguments), {
    path: 'C:\\AI工作区\\AI中控台\\plugins\\dsh-dispatch\\package.json',
  })
  assert.equal(parsed.text, '')
})

test('recovers a call whose closing invoke tag never arrived', () => {
  const text = [
    '<｜DSML｜ calls>',
    '<｜DSML｜ invoke name="bash">',
    '<｜DSML｜ parameter name="command" string="3">ls -A reference</｜DSML｜ parameter>',
  ].join('\n')
  const parsed = extractDsml(text)
  assert.equal(parsed.calls.length, 1)
  assert.equal(parsed.calls[0].name, 'bash')
  assert.deepEqual(JSON.parse(parsed.calls[0].arguments), { command: 'ls -A reference' })
  assert.equal(parsed.text, '')
})

test('recovers a truncated call that follows a complete one', () => {
  const text = [
    '<｜DSML｜ calls>',
    '<｜DSML｜ invoke name="first">',
    '<｜DSML｜ parameter name="value">1</｜DSML｜ parameter>',
    '</｜DSML｜ invoke>',
    '<｜DSML｜ invoke name="second">',
    '<｜DSML｜ parameter name="command">ls -A</｜DSML｜ parameter>',
  ].join('\n')
  const parsed = extractDsml(text)
  assert.equal(parsed.calls.length, 2)
  assert.equal(parsed.calls[0].name, 'first')
  assert.deepEqual(JSON.parse(parsed.calls[0].arguments), { value: 1 })
  assert.equal(parsed.calls[1].name, 'second')
  assert.deepEqual(JSON.parse(parsed.calls[1].arguments), { command: 'ls -A' })
})
