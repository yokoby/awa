// the few settings that are not secret, as plain json next to the vault. nothing about notes ever goes in here
import fs from 'node:fs'
import path from 'node:path'

export const FILE = 'settings.json'
export const DEFAULTS = Object.freeze({ idleMinutes: 5, hotkey: 'Ctrl+Alt+L', clipboardSeconds: 20 })
const RANGES = { idleMinutes: [1, 60], clipboardSeconds: [5, 300] }
const MODIFIERS = ['Ctrl', 'Alt', 'Shift']
const KEY = /^([A-Z0-9]|F([1-9]|1[0-9]|2[0-4]))$/
const F_KEY = /^F\d+$/

export class SettingsError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

// ctrl, alt, shift in that order, then one letter, digit or f key. '' is no hotkey.
// the hotkey is taken from every other app, so a letter or digit needs two modifiers (ctrl+c stays
// copy), an f key needs ctrl or alt, and alt+f4 is refused
export function validHotkey(s) {
  if (s === '') return true
  if (typeof s !== 'string') return false
  const parts = s.split('+')
  const key = parts.pop()
  const mods = MODIFIERS.filter((m) => parts.includes(m))
  if (!KEY.test(key) || parts.join('+') !== mods.join('+') || s === 'Alt+F4') return false
  return F_KEY.test(key) ? mods.includes('Ctrl') || mods.includes('Alt') : mods.length >= 2
}

function valid(name, value) {
  if (name === 'hotkey') return validHotkey(value)
  const [lo, hi] = RANGES[name]
  return Number.isInteger(value) && value >= lo && value <= hi
}

let file = null
let current = { ...DEFAULTS }

// a value that is missing or broken falls back to its default, the others are kept
export function load(dir) {
  file = path.join(dir, FILE)
  let saved = null
  try {
    saved = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    // no file yet, or one that is not json: defaults
  }
  const has = (k) => saved && typeof saved === 'object' && Object.hasOwn(saved, k) && valid(k, saved[k])
  current = Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, has(k) ? saved[k] : DEFAULTS[k]]))
  return get()
}

export const get = () => ({ ...current })

// the settings a patch would give. one bad or unknown field refuses the whole patch
export function merge(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new SettingsError('invalid')
  for (const [k, v] of Object.entries(patch)) {
    if (!Object.hasOwn(DEFAULTS, k) || !valid(k, v)) throw new SettingsError('invalid')
  }
  return { ...current, ...patch }
}

// a tmp file renamed over the old one, so a crash leaves either the old settings or the new ones
export function save(next) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2))
  fs.renameSync(tmp, file)
  current = { ...next }
}
