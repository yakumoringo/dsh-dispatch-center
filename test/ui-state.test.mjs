import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { TOOL_LIBRARY } from '../ui/tool-library.js'

const html = await readFile(new URL('../ui/index.html', import.meta.url), 'utf8')
const scripts = html.split('<script>').slice(1).map((part) => part.split('</script>')[0])

function extractFunction(source, name) {
  const normalized = source.replace(/\r\n/g, '\n')
  const marker = 'function ' + name + '('
  const start = normalized.indexOf(marker)
  if (start === -1) throw new Error('missing function ' + name)
  const end = normalized.indexOf('\n}\n', start)
  if (end === -1) throw new Error('unterminated function ' + name)
  return normalized.slice(start, end + 3)
}

function dirtyHelpers() {
  const source = ['noteDraftUnsaved', 'roleEditorUnsaved', 'hasUnsavedWork']
    .map((name) => extractFunction(scripts[1], name))
    .join('\n')
  return (state) => JSON.parse(runInNewContext(
    source + '\nJSON.stringify({ note: noteDraftUnsaved(), role: roleEditorUnsaved(), any: hasUnsavedWork() })',
    { state },
  ))
}

test('note and role editor drafts count as unsaved work for refresh and page close', () => {
  const evaluate = dirtyHelpers()
  assert.deepEqual(
    evaluate({ dirty: false, noteEditing: 'm', noteDraft: { model: 'm', text: 'typed' }, notes: { m: 'old' }, roleEditing: null, roles: [] }),
    { note: true, role: false, any: true },
  )
  assert.deepEqual(
    evaluate({ dirty: false, noteEditing: 'm', noteDraft: { model: 'm', text: 'old' }, notes: { m: 'old' }, roleEditing: null, roles: [] }),
    { note: false, role: false, any: false },
  )
  assert.deepEqual(
    evaluate({ dirty: false, noteEditing: 'm', noteDraft: { model: 'other', text: 'x' }, notes: { m: 'old' }, roleEditing: null, roles: [] }),
    { note: false, role: false, any: false },
  )
  assert.deepEqual(
    evaluate({ dirty: true, noteEditing: null, noteDraft: null, notes: {}, roleEditing: null, roles: [] }),
    { note: false, role: false, any: true },
  )
  const original = { name: 'A', duty: 'd', prompt: 'p', provider: 'p1', model: 'm1' }
  assert.deepEqual(
    evaluate({ dirty: false, notes: {}, noteEditing: null, noteDraft: null, roles: [original], roleEditing: { index: 0, ...original } }),
    { note: false, role: false, any: false },
  )
  assert.deepEqual(
    evaluate({ dirty: false, notes: {}, noteEditing: null, noteDraft: null, roles: [original], roleEditing: { index: 0, ...original, name: 'A2' } }),
    { note: false, role: true, any: true },
  )
  assert.deepEqual(
    evaluate({ dirty: false, notes: {}, noteEditing: null, noteDraft: null, roles: [], roleEditing: { index: null, name: '', duty: '', prompt: '', provider: '', model: '' } }),
    { note: false, role: false, any: false },
  )
  assert.deepEqual(
    evaluate({ dirty: false, notes: {}, noteEditing: null, noteDraft: null, roles: [], roleEditing: { index: null, name: 'new', duty: '', prompt: '', provider: '', model: '' } }),
    { note: false, role: true, any: true },
  )
  assert.match(html, /if \(hasUnsavedWork\(\) && !confirm\('有未保存的改动，刷新会丢弃，继续？'\)\) return/)
  assert.match(html, /window\.addEventListener\('beforeunload', \(event\) => \{\n  if \(!hasUnsavedWork\(\)\) return/)
  assert.match(html, /if \(noteDraftUnsaved\(\) && !confirm\('介绍草稿尚未保存，还原会丢弃它，继续？'\)\) return/)
})

test('deleting a role keeps the open editor aimed at the same role', () => {
  const source = extractFunction(scripts[1], 'removeRoleAt')
  const run = (roles, roleEditing, index) => {
    const counters = { dirty: 0, renders: 0 }
    const state = { roles, roleEditing }
    const result = runInNewContext(
      source + '\n' + 'removeRoleAt(' + index + '); JSON.stringify({ roles: state.roles, editing: state.roleEditing, dirty: counters.dirty, renders: counters.renders })',
      { state, counters, markDirty: () => { counters.dirty += 1 }, renderRoles: () => { counters.renders += 1 } },
    )
    return JSON.parse(result)
  }
  const make = (name) => ({ name, duty: '', prompt: '', provider: 'p', model: 'm' })
  const editingC = { index: 2, name: 'C', duty: '', prompt: '', provider: 'p', model: 'm' }
  const afterFirst = run([make('A'), make('B'), make('C')], editingC, 0)
  assert.deepEqual(afterFirst.roles.map((role) => role.name), ['B', 'C'])
  assert.equal(afterFirst.editing.index, 1, 'the editor must follow C after A is deleted')
  assert.equal(afterFirst.editing.name, 'C')
  assert.equal(afterFirst.dirty, 1)
  assert.equal(afterFirst.renders, 1)

  const editingB = { index: 1, name: 'B', duty: '', prompt: '', provider: 'p', model: 'm' }
  const afterSecond = run([make('A'), make('B'), make('C')], editingB, 0)
  assert.equal(afterSecond.editing.index, 0, 'the editor must follow B after A is deleted')

  const editingA = { index: 0, name: 'A', duty: '', prompt: '', provider: 'p', model: 'm' }
  const afterThird = run([make('A'), make('B')], editingA, 0)
  assert.equal(afterThird.editing, null, 'deleting the edited role closes its editor')

  const newDraft = { index: null, name: 'new', duty: '', prompt: '', provider: '', model: '' }
  const afterFourth = run([make('A'), make('B')], newDraft, 0)
  assert.deepEqual(afterFourth.editing, newDraft, 'an add editor stays open when another role is removed')
})

test('toggling a model on the models page saves the saved pool, not an unrelated pool draft', async () => {
  const source = [
    'let poolWriteChain = Promise.resolve()',
    extractFunction(scripts[1], 'queuePoolWrite'),
    extractFunction(scripts[1], 'setModelEnabled'),
  ].join('\n')
  const plain = (value) => JSON.parse(JSON.stringify(value))
  const makeSandbox = (state, calls) => ({
    state,
    api: async (path, init) => {
      calls.apis.push({ path, body: JSON.parse(init.body) })
      return { pool: calls.apis[calls.apis.length - 1].body.entries }
    },
    loadModels: async () => { calls.loaded += 1; return true },
    renderPool: () => { calls.rendered += 1 },
    settingsUnsaved: () => false,
    rolesUnsaved: () => false,
    toast: (...args) => calls.toasts.push(args),
  })
  const dirtyCalls = { apis: [], toasts: [], loaded: 0, rendered: 0 }
  const saved = [
    { provider: 'p1', model: 'm1', enabled: true },
    { provider: 'p2', model: 'm2', enabled: true },
  ]
  const dirtyState = {
    pool: [{ provider: 'p1', model: 'm1', enabled: true }],
    savedPool: JSON.parse(JSON.stringify(saved)),
    dirty: true,
  }
  const dirtySandbox = makeSandbox(dirtyState, dirtyCalls)
  const runDirty = runInNewContext(source + '\nglobalThis.__run = (route, model, enabled) => setModelEnabled(route, model, enabled)', dirtySandbox)
  await dirtySandbox.__run({ provider: 'p1' }, { id: 'm1' }, false)
  assert.deepEqual(dirtyCalls.apis[0].body.entries, [
    { provider: 'p1', model: 'm1', enabled: false },
    { provider: 'p2', model: 'm2', enabled: true },
  ], 'the PUT body is based on savedPool, so the saved p2 row survives')
  assert.deepEqual(plain(dirtyState.savedPool), [
    { provider: 'p1', model: 'm1', enabled: false },
    { provider: 'p2', model: 'm2', enabled: true },
  ])
  assert.deepEqual(plain(dirtyState.pool), [{ provider: 'p1', model: 'm1', enabled: true }], 'the unsaved draft must stay untouched')
  assert.equal(dirtyState.dirty, true, 'the unsaved pool draft keeps the dirty flag set')
  assert.equal(dirtyCalls.toasts[0][0], '已停用')

  const cleanCalls = { apis: [], toasts: [], loaded: 0, rendered: 0 }
  const cleanState = {
    pool: JSON.parse(JSON.stringify(saved)),
    savedPool: JSON.parse(JSON.stringify(saved)),
    dirty: false,
  }
  const cleanSandbox = makeSandbox(cleanState, cleanCalls)
  runInNewContext(source + '\nglobalThis.__run = (route, model, enabled) => setModelEnabled(route, model, enabled)', cleanSandbox)
  await cleanSandbox.__run({ provider: 'p1' }, { id: 'm1' }, false)
  assert.deepEqual(plain(cleanState.savedPool), [
    { provider: 'p1', model: 'm1', enabled: false },
    { provider: 'p2', model: 'm2', enabled: true },
  ])
  assert.deepEqual(plain(cleanState.pool), plain(cleanState.savedPool), 'a clean draft follows the saved answer')
  assert.equal(cleanState.dirty, false)
})

test('the tool library plugin group lists every dispatch tool the plugin registers', () => {
  const group = TOOL_LIBRARY.find((item) => item.group.includes('号池派发'))
  assert.ok(group, 'plugin group must exist')
  const names = group.tools.map((tool) => tool.name).sort()
  assert.deepEqual(names, ['dispatch_catalog', 'dispatch_model', 'dispatch_open_ui', 'dispatch_permissions', 'dispatch_ui_status'])
})