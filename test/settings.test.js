import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as settings from '../lib/settings.js'

let dir
let file
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'awa-settings-'))
  file = path.join(dir, settings.FILE)
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

const code = (fn) => {
  try {
    fn()
    return null
  } catch (e) {
    return e.code
  }
}

test('no file, or a file that is not json, gives the defaults', () => {
  assert.deepEqual(settings.load(dir), settings.DEFAULTS)
  fs.writeFileSync(file, '{ not json')
  assert.deepEqual(settings.load(dir), settings.DEFAULTS)
  fs.writeFileSync(file, 'null')
  assert.deepEqual(settings.load(dir), settings.DEFAULTS)
})

test('a broken value falls back to its default, the good ones and only known keys are kept', () => {
  fs.writeFileSync(file, JSON.stringify({ idleMinutes: 9, hotkey: 'L', clipboardSeconds: 2.5, extra: 'x' }))
  assert.deepEqual(settings.load(dir), { ...settings.DEFAULTS, idleMinutes: 9 })
})

test('save writes plain json that the next load reads back, and leaves no tmp', () => {
  settings.load(dir)
  settings.save(settings.merge({ idleMinutes: 12, hotkey: '' }))
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { ...settings.DEFAULTS, idleMinutes: 12, hotkey: '' })
  assert.deepEqual(fs.readdirSync(dir), [settings.FILE])
  assert.deepEqual(settings.load(dir), { ...settings.DEFAULTS, idleMinutes: 12, hotkey: '' })
})

test('merge refuses the whole patch for one bad or unknown field and changes nothing', () => {
  settings.load(dir)
  for (const bad of [null, [], 'x', { idleMinutes: 0 }, { idleMinutes: 61 }, { idleMinutes: '5' }, { clipboardSeconds: 4 },
    { idleMinutes: 10, nope: 1 }, JSON.parse('{"__proto__": 1}'), { hotkey: 5 }]) {
    assert.equal(code(() => settings.merge(bad)), 'invalid', JSON.stringify(bad))
  }
  assert.deepEqual(settings.get(), settings.DEFAULTS)
  assert.deepEqual(settings.merge({ clipboardSeconds: 300 }), { ...settings.DEFAULTS, clipboardSeconds: 300 })
})

test('a hotkey needs two modifiers for a letter or digit, ctrl or alt for an f key, in order', () => {
  for (const ok of ['', 'Ctrl+Alt+L', 'Ctrl+Shift+L', 'Alt+Shift+7', 'Ctrl+F12', 'Alt+F5', 'Ctrl+Alt+Shift+F24']) {
    assert.equal(settings.validHotkey(ok), true, ok)
  }
  for (const bad of ['L', 'Shift+L', 'Ctrl+C', 'Alt+7', 'Alt+F4', 'Shift+F5', 'F5', 'Alt+Ctrl+L', 'Ctrl+Ctrl+L', 'Ctrl+l', 'Ctrl+F25', 'Ctrl+Alt', 'Super+L', 'Ctrl+Alt+L+K', 'Ctrl++L', null]) {
    assert.equal(settings.validHotkey(bad), false, String(bad))
  }
})
