// what locks awa on its own. every trigger calls the lock function main.js hands in, which saves,
// drops the key and reloads the page. nothing here ever keeps awa unlocked.
// losing focus does not lock, only these do
import { globalShortcut, powerMonitor } from 'electron'
import { DEFAULTS } from './settings.js'

const MINIMIZED_MS = 30_000
const IDLE_CHECK_MS = 10_000

let lock = () => {}
let isUnlocked = () => false
let idleMinutes = DEFAULTS.idleMinutes
let minimized = null
let idleCheck = null
let registered = '' // the hotkey windows actually gave awa, '' for none

function cancelMinimized() {
  clearTimeout(minimized)
  minimized = null
}

const fire = () => {
  cancelMinimized()
  lock()
}

export function init(hooks) {
  lock = hooks.lock
  isUnlocked = hooks.isUnlocked
  // win+l, and sleep or hibernate. both lock at once, the save before the key goes still runs
  powerMonitor.on('lock-screen', fire)
  powerMonitor.on('suspend', fire)
  // idle time is the whole system's, so typing in another app counts as being there
  idleCheck = setInterval(() => {
    if (isUnlocked() && powerMonitor.getSystemIdleTime() >= idleMinutes * 60) fire()
  }, IDLE_CHECK_MS)
}

// minimized for 30 seconds locks. coming back before that cancels it
export function watch(win) {
  win.on('minimize', () => {
    cancelMinimized()
    minimized = setTimeout(fire, MINIMIZED_MS)
  })
  win.on('restore', cancelMinimized)
  win.on('closed', cancelMinimized)
}

export function setIdleMinutes(minutes) {
  idleMinutes = minutes
}

// register answers false when another app holds the keys, and can throw on a bad accelerator
function grab(accelerator) {
  try {
    return globalShortcut.register(accelerator, fire)
  } catch {
    return false
  }
}

// true once the hotkey is awa's ('' turns it off). when windows refuses it the old one is put back,
// so a refused change leaves the hotkey as it was
export function setHotkey(accelerator) {
  if (accelerator === registered) return true
  const before = registered
  if (before) globalShortcut.unregister(before)
  registered = ''
  if (!accelerator || grab(accelerator)) {
    registered = accelerator
    return true
  }
  if (before && grab(before)) registered = before
  return false
}

export const hotkey = () => registered

export function stop() {
  cancelMinimized()
  clearInterval(idleCheck)
  powerMonitor.removeListener('lock-screen', fire)
  powerMonitor.removeListener('suspend', fire)
  globalShortcut.unregisterAll()
  registered = ''
}
