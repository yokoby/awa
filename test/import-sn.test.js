import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parse } from '../lib/import-sn.js'
import { LIMITS } from '../lib/session.js'

// fake data only, shaped like a decrypted standard notes backup
const noteItem = (uuid, content, extra = {}) => ({
  uuid,
  content_type: 'Note',
  created_at: '2024-03-01T09:00:00.000Z',
  updated_at: '2024-03-02T10:00:00.000Z',
  content: { title: '', text: '', noteType: 'plain-text', references: [], appData: {}, ...content },
  ...extra,
})
const tagItem = (uuid, title, noteIds, content = {}) => ({
  uuid,
  content_type: 'Tag',
  content: { title, references: noteIds.map((id) => ({ uuid: id, content_type: 'Note' })), ...content },
})
const backup = (items) => JSON.stringify({ version: '004', items })
const code = (fn) => {
  try {
    fn()
    return null
  } catch (e) {
    return e.code
  }
}

test('a plain note keeps its title, text, tags, pin and dates', () => {
  const result = parse(backup([
    noteItem('n1', {
      title: 'groceries',
      text: 'milk\nbread',
      appData: { 'org.standardnotes.sn': { pinned: true, client_updated_at: '2024-03-05T08:00:00.000Z' } },
    }),
    noteItem('n2', { title: 'plain', text: 'no tags' }),
    tagItem('t1', 'home', ['n1']),
    tagItem('t2', 'lists', ['n1', 'missing']),
    { uuid: 'x', content_type: 'SN|Component', content: {} },
  ]))
  assert.deepEqual(result.notes, [
    {
      title: 'groceries', body: 'milk\nbread', tags: ['home', 'lists'], pinned: true,
      created: Date.parse('2024-03-01T09:00:00.000Z'), updated: Date.parse('2024-03-05T08:00:00.000Z'),
    },
    {
      title: 'plain', body: 'no tags', tags: [], pinned: false,
      created: Date.parse('2024-03-01T09:00:00.000Z'), updated: Date.parse('2024-03-02T10:00:00.000Z'),
    },
  ])
  assert.deepEqual(result.skipped, [])
  assert.equal(result.trashed, 0)
  assert.equal(result.cut, 0)
})

test('trashed notes are counted, super and oversized notes are skipped and listed', () => {
  const result = parse(backup([
    noteItem('n1', { title: 'gone', trashed: true }),
    noteItem('n2', { title: 'rich', noteType: 'super', text: '{"root":{}}' }),
    noteItem('n3', { title: 'huge', text: 'x'.repeat(LIMITS.body + 1) }),
    noteItem('n4', { title: 'kept' }),
    tagItem('t1', 'trashed tag', ['n4'], { trashed: true }),
  ]))
  assert.deepEqual(result.notes.map((n) => [n.title, n.tags]), [['kept', []]])
  assert.equal(result.trashed, 1)
  assert.deepEqual(result.skipped, [{ title: 'rich', reason: 'super' }, { title: 'huge', reason: 'too-long' }])
})

test('archived notes get a tag, long titles and tags are cut and counted', () => {
  const many = Array.from({ length: LIMITS.tags + 3 }, (_, i) => tagItem(`t${i}`, `tag ${i}`, ['n2']))
  const result = parse(backup([
    noteItem('n1', { title: 'old', appData: { 'org.standardnotes.sn': { archived: true } } }),
    noteItem('n2', { title: 't'.repeat(LIMITS.title + 10) }),
    noteItem('n3', { title: 'long tag' }),
    tagItem('long', 'x'.repeat(LIMITS.tag + 5), ['n3']),
    tagItem('dup', '  Archived ', ['n1']),
    ...many,
  ]))
  const [old, long, longTag] = result.notes
  assert.deepEqual(old.tags, ['Archived'], 'folded into the tag the note already has')
  assert.equal(long.title.length, LIMITS.title)
  assert.equal(long.tags.length, LIMITS.tags)
  assert.deepEqual(longTag.tags, ['x'.repeat(LIMITS.tag)])
  assert.equal(result.cut, 2)
})

test('a byte order mark in front of the json is fine', () => {
  assert.equal(parse(`﻿${backup([noteItem('n1', { title: 'a' })])}`).notes.length, 1)
})

test('a date that does not parse becomes the import time', () => {
  const before = Date.now()
  const [n] = parse(backup([noteItem('n1', { title: 'a' }, { created_at: 'yesterday', updated_at: 42 })])).notes
  assert.ok(n.created >= before && n.created <= Date.now())
  assert.ok(n.updated >= before && n.updated <= Date.now())
})

test('anything that is not a decrypted standard notes backup is refused', () => {
  for (const text of ['', 'not json', '[]', 'null', '{"items":{}}', JSON.stringify({ notes: [] })]) {
    assert.equal(code(() => parse(text)), 'not-sn', text)
  }
  const encrypted = backup([{ uuid: 'n1', content_type: 'Note', content: '004:fakenonce:fakecipher' }])
  assert.equal(code(() => parse(encrypted)), 'sn-encrypted')
})
