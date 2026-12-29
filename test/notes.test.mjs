import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sanitizeNotes } from '../store.js'

test('keeps trimmed non-empty descriptions', () => {
  const notes = sanitizeNotes({ 'model-a': '  good at code  ', 'model-b': 'fast' })
  assert.deepEqual(notes, { 'model-a': 'good at code', 'model-b': 'fast' })
})

test('drops blank, non-string and malformed entries', () => {
  const notes = sanitizeNotes({ '': 'x', '   ': 'y', 'model-a': '', 'model-b': '   ', 'model-c': 5, 'model-d': null })
  assert.deepEqual(notes, {})
})

test('trims model keys and caps text at 2000 characters', () => {
  const long = 'x'.repeat(2500)
  const notes = sanitizeNotes({ ' model-a ': long })
  assert.equal(notes['model-a'].length, 2000)
})

test('caps the number of stored descriptions', () => {
  const raw = {}
  for (let index = 0; index < 600; index += 1) raw[`model-${index}`] = 'note'
  assert.equal(Object.keys(sanitizeNotes(raw)).length, 500)
})

test('returns an empty map for non-object input', () => {
  assert.deepEqual(sanitizeNotes(undefined), {})
  assert.deepEqual(sanitizeNotes(null), {})
  assert.deepEqual(sanitizeNotes([]), {})
  assert.deepEqual(sanitizeNotes('text'), {})
})
