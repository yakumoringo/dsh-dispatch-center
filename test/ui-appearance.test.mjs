import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const html = await readFile(new URL('../ui/index.html', import.meta.url), 'utf8')
const scripts = html.split('<script>').slice(1).map((part) => part.split('</script>')[0])

test('WebUI ships the appearance workshop and keeps the original control ids', () => {
  for (const id of [
    'appearance-open', 'appearance-open-settings', 'appearance-panel', 'appearance-backdrop',
    'appearance-close', 'appearance-done', 'appearance-reset', 'appearance-summary',
    'appearance-resolved', 'appearance-preview-label', 'appearance-title',
    'refresh', 'tab-pool', 'tab-models', 'tab-settings', 'tab-tools', 'tab-roles',
    'panel-pool', 'panel-models', 'panel-settings', 'panel-tools', 'panel-roles',
    'role-list', 'role-add', 'role-state', 'tab-count-roles',
    'pool-list', 'model-list', 'tool-list', 'cli-enabled', 'cli-providers-meta',
    'tool-allow', 'auto-open', 'port', 'throttle-concurrency', 'throttle-rpm',
    'save', 'revert', 'hint', 'toast', 'port-chip',
  ]) {
    assert.match(html, new RegExp('id="' + id + '"'), 'missing id ' + id)
  }
  assert.match(html, /const TOKEN = '__DISPATCH_TOKEN__'/)

  const controls = (key) => [...html.matchAll(new RegExp('data-appearance="' + key + '"', 'g'))].length
  assert.equal(controls('theme'), 5)
  assert.equal(controls('accent'), 7)
  assert.equal(controls('density'), 3)
  assert.equal(controls('radius'), 4)
  assert.equal(controls('fontSize'), 4)
  assert.equal(controls('backdrop'), 3)
  assert.equal(controls('motion'), 2)
  assert.equal(controls('overview'), 2)
  for (const value of ['system', 'porcelain', 'orbit', 'pine', 'sand']) {
    assert.match(html, new RegExp('data-appearance="theme" data-value="' + value + '"'))
  }
})

test('WebUI appearance is local-only, theme-aware and offline', () => {
  assert.match(html, /dsh\.dispatch\.appearance\.v1/)
  assert.match(html, /localStorage\.getItem\(APPEARANCE_KEY\)/)
  assert.match(html, /localStorage\.setItem\(APPEARANCE_KEY/)
  assert.match(html, /data-theme="orbit"/)
  assert.match(html, /data-theme="pine"/)
  assert.match(html, /data-theme="sand"/)
  assert.match(html, /prefers-color-scheme: dark/)
  assert.match(html, /data-backdrop="grid"/)
  assert.match(html, /data-motion="off"/)
  assert.match(html, /data-overview="hide"/)
  assert.doesNotMatch(html, /<link\b[^>]*href=/i, 'the page must not load external stylesheets or fonts')
  assert.doesNotMatch(html, /<script\b[^>]*\bsrc=/i, 'the page must not load external scripts')
  assert.doesNotMatch(html, /url\(\s*['"]?https?:/i, 'the page must not reference remote assets')
})

test('WebUI derived overview cards exist for every page', () => {
  for (const id of [
    'stat-pool-enabled', 'stat-pool-progress', 'stat-pool-routes', 'stat-pool-cooling', 'stat-pool-throttle',
    'stat-model-models', 'stat-model-routes', 'stat-model-enabled', 'stat-model-editable',
    'stat-settings-cli', 'stat-settings-throttle', 'stat-settings-allow', 'stat-settings-port',
    'stat-tools-total', 'stat-tools-groups', 'stat-tools-shown',
    'tab-count-pool', 'tab-count-models', 'tab-count-tools',
  ]) {
    assert.match(html, new RegExp('id="' + id + '"'), 'missing overview id ' + id)
  }
  assert.match(html, /function updateOverview\(\)/)
  assert.match(html, /aria-valuemax="100"/)
})

test('WebUI inline scripts parse as JavaScript', () => {
  assert.equal(scripts.length, 2)
  for (const script of scripts) assert.doesNotThrow(() => new Function(script))
})

function colorOf(value) {
  if (typeof value === 'object') return value
  const input = String(value).trim()
  if (input.startsWith('#')) {
    let hex = input.slice(1)
    if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('')
    return { r: parseInt(hex.slice(0, 2), 16), g: parseInt(hex.slice(2, 4), 16), b: parseInt(hex.slice(4, 6), 16), a: 1 }
  }
  const match = /^rgba?\(([^)]+)\)$/i.exec(input)
  if (!match) throw new Error('unsupported CSS color: ' + input)
  const parts = match[1].split(',').map((part) => Number(part.trim()))
  return { r: parts[0], g: parts[1], b: parts[2], a: parts[3] ?? 1 }
}

function over(foreground, background) {
  const fg = colorOf(foreground)
  const bg = colorOf(background)
  return {
    r: fg.r * fg.a + bg.r * (1 - fg.a),
    g: fg.g * fg.a + bg.g * (1 - fg.a),
    b: fg.b * fg.a + bg.b * (1 - fg.a),
    a: 1,
  }
}

function luminance(value) {
  const color = colorOf(value)
  const channels = [color.r, color.g, color.b].map((channel) => {
    const c = channel / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2]
}

function contrast(foreground, background) {
  const a = luminance(foreground)
  const b = luminance(background)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

function mixColor(from, to, amount) {
  const a = colorOf(from)
  const b = colorOf(to)
  return {
    r: a.r * (1 - amount) + b.r * amount,
    g: a.g * (1 - amount) + b.g * amount,
    b: a.b * (1 - amount) + b.b * amount,
    a: 1,
  }
}

function customProperties(style, selector) {
  const props = {}
  const marker = selector + ' {'
  let from = 0
  for (;;) {
    const start = style.indexOf(marker, from)
    if (start === -1) break
    const end = style.indexOf('}', start)
    for (const line of style.slice(start + marker.length, end).split(';')) {
      const colon = line.indexOf(':')
      if (colon === -1) continue
      const name = line.slice(0, colon).trim()
      if (name.startsWith('--')) props[name] = line.slice(colon + 1).trim()
    }
    from = end + 1
  }
  return props
}

test('every theme and accent clears 4.5:1 on actual text surfaces', () => {
  const style = /<style>([\s\S]*?)<\/style>/.exec(html)[1]
  const base = customProperties(style, ':root')
  const themeNames = ['porcelain', 'orbit', 'pine', 'sand']
  const themes = Object.fromEntries(themeNames.map((name) => [
    name,
    { ...base, ...customProperties(style, ':root[data-theme="' + name + '"]') },
  ]))
  const accents = [...html.matchAll(/(\w+): \{ light: \['(#[0-9A-Fa-f]{6})', '(#[0-9A-Fa-f]{6})'\], dark: \['(#[0-9A-Fa-f]{6})', '(#[0-9A-Fa-f]{6})'\] \}/g)]
  assert.equal(accents.length, 6, 'expected all six custom accent pairs')
  const mainAccents = [...html.matchAll(/(\w+): \{ label: '[^']+', light: \['(#[0-9A-Fa-f]{6})', '(#[0-9A-Fa-f]{6})'\], dark: \['(#[0-9A-Fa-f]{6})', '(#[0-9A-Fa-f]{6})'\] \}/g)]
  assert.equal(mainAccents.length, 6, 'expected all six ACCENT_INFO pairs')
  const pairMap = (entries) => Object.fromEntries(entries.map(([, key, light, lightOn, dark, darkOn]) => [key, { light: [light, lightOn], dark: [dark, darkOn] }]))
  assert.deepEqual(pairMap(mainAccents), pairMap(accents), 'boot and main accent palettes must stay identical')

  for (const [name, tokens] of Object.entries(themes)) {
    const panel = tokens['--panel']
    const surfaces = {
      bg: tokens['--bg'],
      panel,
      panel2: tokens['--panel-2'],
      panel3: tokens['--panel-3'],
      accentSoft: over(tokens['--accent-soft'], panel),
      okSoft: tokens['--ok-soft'],
      warnSoft: tokens['--warn-soft'],
      dangerSoft: tokens['--danger-soft'],
    }
    for (const token of ['--text', '--text-2', '--muted', '--muted-2', '--accent', '--accent-hover', '--ok', '--warn', '--danger']) {
      for (const [surfaceName, surface] of Object.entries(surfaces)) {
        const ratio = contrast(tokens[token], surface)
        assert.ok(ratio >= 4.5, name + ' ' + token + ' on ' + surfaceName + ' is ' + ratio.toFixed(2) + ':1')
      }
    }
    assert.ok(contrast(tokens['--on-accent'], tokens['--accent']) >= 4.5, name + ' --on-accent on --accent')
    assert.ok(contrast(tokens['--on-danger'], tokens['--danger']) >= 4.5, name + ' --on-danger on --danger')

    const mode = name === 'orbit' || name === 'pine' ? 'dark' : 'light'
    for (const [, accentName, light, lightOn, dark, darkOn] of accents) {
      const accent = mode === 'dark' ? dark : light
      const onAccent = mode === 'dark' ? darkOn : lightOn
      const accentSurfaces = {
        ...surfaces,
        accentSoft: over({ ...colorOf(accent), a: mode === 'dark' ? 0.16 : 0.11 }, panel),
      }
      const hover = mixColor(accent, mode === 'dark' ? '#FFFFFF' : '#000000', 0.14)
      for (const [surfaceName, surface] of Object.entries(accentSurfaces)) {
        const ratio = contrast(accent, surface)
        assert.ok(ratio >= 4.5, name + ' ' + accentName + ' accent on ' + surfaceName + ' is ' + ratio.toFixed(2) + ':1')
        const hoverRatio = contrast(hover, surface)
        assert.ok(hoverRatio >= 4.5, name + ' ' + accentName + ' hover on ' + surfaceName + ' is ' + hoverRatio.toFixed(2) + ':1')
      }
      assert.ok(contrast(onAccent, accent) >= 4.5, name + ' ' + accentName + ' button text')
    }
  }
})

function extractFunction(source, name) {
  const normalized = source.replace(/\r\n/g, '\n')
  const marker = 'function ' + name + '('
  const start = normalized.indexOf(marker)
  if (start === -1) throw new Error('missing function ' + name)
  const end = normalized.indexOf('\n}\n', start)
  if (end === -1) throw new Error('unterminated function ' + name)
  return normalized.slice(start, end + 3)
}

test('WebUI boot tolerates unreadable, malformed and hostile appearance storage', () => {
  const boot = (raw, throws = false) => {
    const style = { values: {}, setProperty(name, value) { this.values[name] = value } }
    const root = { dataset: {}, style }
    const localStorage = {
      getItem(key) {
        if (throws) throw new Error('storage blocked')
        return key === 'dsh.dispatch.appearance.v1' ? raw : null
      },
    }
    assert.doesNotThrow(() => runInNewContext(scripts[0], {
      localStorage,
      window: { matchMedia: () => ({ matches: false }) },
      document: { documentElement: root },
    }))
    return { dataset: { ...root.dataset }, style: { ...style.values } }
  }
  const normal = boot(null)
  assert.equal(normal.dataset.theme, 'porcelain')
  assert.equal(normal.dataset.themePref, 'system')
  assert.equal(normal.dataset.fontsize, '14')
  assert.equal(normal.style['--accent'], '#245EDB')
  for (const raw of ['{', 'null', '[]', '{"fontSize":{"toString":null}}', '{"fontSize":[]}', '{"fontSize":"bogus"}', '{"theme":{"toString":null}}']) {
    const result = boot(raw)
    assert.equal(result.dataset.theme, 'porcelain', raw)
    assert.equal(result.dataset.fontsize, '14', raw)
  }
  assert.equal(boot('{"theme":"pine"}', true).dataset.themePref, 'system')
  const custom = boot(JSON.stringify({
    theme: 'pine', accent: 'violet', density: 'compact', radius: 'round', fontSize: 16,
    backdrop: 'grid', motion: 'off', overview: 'hide',
  }))
  assert.equal(custom.dataset.theme, 'pine')
  assert.equal(custom.dataset.themePref, 'pine')
  assert.equal(custom.dataset.density, 'compact')
  assert.equal(custom.dataset.radius, 'round')
  assert.equal(custom.dataset.fontsize, '16')
  assert.equal(custom.dataset.backdrop, 'grid')
  assert.equal(custom.dataset.motion, 'off')
  assert.equal(custom.dataset.overview, 'hide')
  assert.equal(custom.style['--accent'], '#B7A0FF')
  assert.equal(custom.style['--on-accent'], '#17122A')
  assert.equal(custom.style['--accent-soft'], 'rgba(183,160,255,0.16)')
})

test('readAppearance returns defaults for malformed storage without throwing', () => {
  const defaults = {
    theme: 'system', accent: 'default', density: 'standard', radius: 'soft',
    fontSize: 14, backdrop: 'glow', motion: 'system', overview: 'show',
  }
  const lists = {
    theme: ['system', 'porcelain', 'orbit', 'pine', 'sand'],
    accent: ['default', 'blue', 'violet', 'cyan', 'green', 'orange', 'rose'],
    density: ['compact', 'standard', 'spacious'],
    radius: ['sharp', 'medium', 'soft', 'round'],
    fontSize: [13, 14, 15, 16],
    backdrop: ['plain', 'glow', 'grid'],
    motion: ['system', 'off'],
    overview: ['show', 'hide'],
  }
  const source = extractFunction(scripts[1], 'readAppearance')
  const read = (raw, throws = false) => {
    const localStorage = {
      getItem() {
        if (throws) throw new Error('storage blocked')
        return raw
      },
    }
    return JSON.parse(JSON.stringify(runInNewContext(source + '\nreadAppearance()', {
      localStorage,
      APPEARANCE_KEY: 'dsh.dispatch.appearance.v1',
      APPEARANCE_DEFAULTS: defaults,
      APPEARANCE_LISTS: lists,
    })))
  }
  for (const raw of [
    null, '{', 'null', '[]', '42', '"text"', '{"fontSize":{"toString":null}}',
    '{"fontSize":[]}', '{"fontSize":"bogus"}', '{"fontSize":true}',
    '{"theme":"evil"}', '{"theme":{"toString":null}}',
  ]) {
    assert.deepEqual(read(raw), defaults, String(raw))
  }
  assert.deepEqual(read('{"theme":"pine"}', true), defaults)
  assert.deepEqual(read(JSON.stringify({
    theme: 'pine', accent: 'violet', density: 'compact', radius: 'round', fontSize: '16',
    backdrop: 'grid', motion: 'off', overview: 'hide',
  })), {
    theme: 'pine', accent: 'violet', density: 'compact', radius: 'round', fontSize: 16,
    backdrop: 'grid', motion: 'off', overview: 'hide',
  })
  assert.deepEqual(read('{"fontSize":15,"theme":"orbit","unknown":true}'), {
    ...defaults, theme: 'orbit', fontSize: 15,
  })
})

test('appearance changes persist separately and never mark business dirty or call APIs', () => {
  const defaults = {
    theme: 'system', accent: 'default', density: 'standard', radius: 'soft',
    fontSize: 14, backdrop: 'glow', motion: 'system', overview: 'show',
  }
  const lists = {
    theme: ['system', 'porcelain', 'orbit', 'pine', 'sand'],
    accent: ['default', 'blue', 'violet', 'cyan', 'green', 'orange', 'rose'],
    density: ['compact', 'standard', 'spacious'],
    radius: ['sharp', 'medium', 'soft', 'round'],
    fontSize: [13, 14, 15, 16],
    backdrop: ['plain', 'glow', 'grid'],
    motion: ['system', 'off'],
    overview: ['show', 'hide'],
  }
  const calls = { apply: 0, dirty: 0, api: 0, toast: [] }
  const storage = new Map()
  const sandbox = {
    APPEARANCE_KEY: 'dsh.dispatch.appearance.v1',
    APPEARANCE_DEFAULTS: defaults,
    APPEARANCE_LISTS: lists,
    appearance: { ...defaults },
    localStorage: {
      setItem(key, value) { storage.set(key, String(value)) },
      getItem(key) { return storage.has(key) ? storage.get(key) : null },
    },
    applyAppearance() { calls.apply += 1 },
    toast(message) { calls.toast.push(message) },
    markDirty() { calls.dirty += 1 },
    api() { calls.api += 1 },
  }
  const source = ['saveAppearance', 'setAppearance', 'resetAppearance']
    .map((name) => extractFunction(scripts[1], name))
    .join('\n')
  runInNewContext(source + '\nglobalThis.__snapshot = () => JSON.stringify(appearance); globalThis.__set = setAppearance; globalThis.__reset = resetAppearance;', sandbox)
  const snapshot = () => JSON.parse(sandbox.__snapshot())

  sandbox.__set('theme', 'orbit')
  sandbox.__set('accent', 'violet')
  sandbox.__set('fontSize', 16)
  assert.equal(snapshot().theme, 'orbit')
  assert.equal(snapshot().fontSize, 16)
  const applied = calls.apply
  sandbox.__set('theme', 'not-a-theme')
  sandbox.__set('fontSize', 'not-a-size')
  sandbox.__set('__proto__', 'polluted')
  assert.equal(calls.apply, applied)
  assert.equal(calls.dirty, 0)
  assert.equal(calls.api, 0)
  assert.deepEqual([...storage.keys()], ['dsh.dispatch.appearance.v1'])
  const saved = JSON.parse(storage.get('dsh.dispatch.appearance.v1'))
  assert.deepEqual(Object.keys(saved).sort(), Object.keys(defaults).sort())
  assert.equal(saved.theme, 'orbit')
  assert.equal(saved.accent, 'violet')
  assert.equal(saved.fontSize, 16)
  assert.equal(Object.prototype.hasOwnProperty.call(saved, 'pool'), false)
  sandbox.__reset()
  assert.deepEqual(snapshot(), defaults)
  assert.equal(calls.toast.at(-1), '已恢复默认外观')
  assert.equal(calls.dirty, 0)
  assert.equal(calls.api, 0)
})
