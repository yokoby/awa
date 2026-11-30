// end to end check of the lock, started by test/e2e/run.js (`npm run test:e2e`). drives the real main.js
// with its window never shown, against the throwaway userData folder run.js made, holding fake notes
import { app, BrowserWindow, dialog, globalShortcut, ipcMain, powerMonitor } from 'electron'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as lockTriggers from '../../lib/lock.js'
import * as session from '../../lib/session.js'
import { DEFAULTS, FILE as SETTINGS_FILE } from '../../lib/settings.js'

// only ever a throwaway folder under the temp folder, never a real vault
const userData = process.env.AWA_E2E_USER_DATA
if (!userData || !path.resolve(userData).startsWith(path.join(os.tmpdir(), 'awa-e2e-'))) {
  throw new Error('start this through test/e2e/run.js')
}
const settingsFile = path.join(userData, SETTINGS_FILE)
const saved = () => {
  try {
    return JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
  } catch {
    return {}
  }
}
const PW = 'e2e password one'
const CANARY = `canary${crypto.randomBytes(8).toString('hex')}`

// main.js pins userData and shows its window when ready. both are bent here, before main.js loads
const setPath = app.setPath.bind(app)
app.setPath = (name, p) => setPath(name, name === 'userData' ? userData : p)
for (const m of ['show', 'showInactive', 'focus']) BrowserWindow.prototype[m] = function () {}
// what main answered to app:set-visible and notes:import. a page that is being locked dies before it can pass
// the answer on
const visibleAnswers = []
const importAnswers = []
const handle = ipcMain.handle.bind(ipcMain)
ipcMain.handle = (channel, fn) =>
  handle(channel, async (...args) => {
    const answer = await fn(...args)
    if (channel === 'app:set-visible') visibleAnswers.push(answer)
    if (channel === 'notes:import') importAnswers.push(answer)
    return answer
  })
// the file picker never opens, each step says what it answers
let pickFile = async () => ({ canceled: true, filePaths: [] })
let picks = 0
dialog.showOpenDialog = async (...args) => {
  picks += 1
  return pickFile(...args)
}
// the real idle time of whoever sits at the pc must not lock in the middle of a step
let idleSeconds = 0
powerMonitor.getSystemIdleTime = () => idleSeconds

// hotkeys: only these combos nobody uses are registered with windows for real, any other (the default
// ctrl+alt+l included) is only recorded, so the run never takes keys from whoever uses the pc.
// TAKEN plays a combo another app already holds
const REAL = new Set(['Ctrl+Alt+Shift+F23', 'Ctrl+Alt+Shift+F22'])
const TAKEN = 'Ctrl+Alt+Shift+F21'
const hotkeys = new Map() // what awa holds now, accelerator -> callback
const real = {
  register: globalShortcut.register.bind(globalShortcut),
  unregister: globalShortcut.unregister.bind(globalShortcut),
  unregisterAll: globalShortcut.unregisterAll.bind(globalShortcut),
  isRegistered: globalShortcut.isRegistered.bind(globalShortcut),
}
globalShortcut.register = (accelerator, fn) => {
  if (accelerator === TAKEN || (REAL.has(accelerator) && !real.register(accelerator, fn))) return false
  hotkeys.set(accelerator, fn)
  return true
}
globalShortcut.unregister = (accelerator) => {
  hotkeys.delete(accelerator)
  if (REAL.has(accelerator)) real.unregister(accelerator)
}
globalShortcut.unregisterAll = () => {
  hotkeys.clear()
  real.unregisterAll()
}

const results = []
let failed = false
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function until(fn, what, ms = 15000) {
  const end = Date.now() + ms
  let last = ''
  while (Date.now() < end) {
    try {
      if (await fn()) return
    } catch (e) {
      last = ` (${e.message})`
    }
    await sleep(50)
  }
  throw new Error(`timed out waiting for ${what}${last}`)
}

async function step(name, fn) {
  try {
    await fn()
    results.push(`ok - ${name}`)
  } catch (e) {
    failed = true
    results.push(`not ok - ${name}: ${e.message.replace(/\s+/g, ' ')}`)
  }
}

let win
const wc = () => win.webContents
// a call that lands while the page reloads never settles, so every call gets a deadline
const js = (code) =>
  Promise.race([wc().executeJavaScript(code), sleep(3000).then(() => Promise.reject(new Error('page did not answer')))])
const set = (id, value) => `(() => { const el = document.getElementById(${JSON.stringify(id)}); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input')) })()`
const click = (id) => `document.getElementById(${JSON.stringify(id)}).click()`
const onUnlockScreen = () =>
  js(`document.body.classList.contains('locked') && !document.getElementById('unlock-screen').classList.contains('hidden') && document.getElementById('unlock-submit').textContent !== ''`)

// the text anywhere in the page: markup, input values, or any string in the js heap.
// the search runs here in main, sending the text to the page would put it in the heap being checked
const domHas = async (text) =>
  (await js(`document.documentElement.outerHTML + [...document.querySelectorAll('input, textarea')].map((el) => el.value).join('')`)).includes(text)

async function heapHas(text) {
  const d = wc().debugger
  d.attach('1.3')
  const chunks = []
  const onMessage = (_e, method, params) => method === 'HeapProfiler.addHeapSnapshotChunk' && chunks.push(params.chunk)
  d.on('message', onMessage)
  try {
    await d.sendCommand('HeapProfiler.enable')
    await d.sendCommand('HeapProfiler.takeHeapSnapshot', { reportProgress: false })
  } finally {
    d.removeListener('message', onMessage)
    d.detach()
  }
  return chunks.join('').includes(text)
}

async function unlockWith(password) {
  await until(onUnlockScreen, 'the unlock screen')
  await js(set('unlock-password', password))
  await js(click('unlock-submit'))
  await until(() => js(`!document.body.classList.contains('locked') && document.getElementById('note-list').children.length > 0`), 'notes after unlock')
}

const openBody = () => js(`document.getElementById('note-body').value`)

// fires a trigger and checks the lock went all the way: new renderer process, unlock screen, no note text
async function expectLock(trigger) {
  const pid = wc().getOSProcessId()
  await trigger()
  await until(async () => {
    const now = wc().getOSProcessId()
    return now && now !== pid && (await onUnlockScreen())
  }, 'a reloaded unlock screen').catch(async (e) => {
    const screen = await onUnlockScreen().catch((err) => `error ${err.message}`)
    throw new Error(`${e.message} (pid ${pid} -> ${wc().getOSProcessId()}, unlock screen ${screen}, unlocked ${session.isUnlocked()})`)
  })
  assert.equal(session.isUnlocked(), false, 'main still unlocked')
  assert.equal(await domHas(CANARY), false, 'note text in the page')
  assert.equal(await heapHas(CANARY), false, 'note text in the renderer heap')
}

async function run() {
  await until(async () => (win = BrowserWindow.getAllWindows()[0]) && (await onUnlockScreen()), 'the create screen')

  await step('create a vault and a note holding the canary', async () => {
    await js(set('unlock-password', PW))
    await js(set('unlock-confirm', PW))
    await js(click('unlock-submit'))
    await until(() => js(`!document.body.classList.contains('locked')`), 'unlocked after create')
    await js(click('note-new'))
    await until(() => js(`!document.getElementById('editor').classList.contains('hidden')`), 'the editor')
    await js(set('note-title', 'fake note'))
    await js(set('note-body', `fake body ${CANARY}`))
    await sleep(1500)
    assert.equal(await heapHas(CANARY), true, 'the heap check does not see the note, so it proves nothing')
  })

  await step('lock from the page saves the last edit, drops the key and reloads the renderer', async () => {
    // typed right before the lock, still waiting for its autosave
    await js(set('note-body', `fake body ${CANARY} last edit`))
    await expectLock(() => js('api.lock()'))
    await unlockWith(PW)
    assert.equal(await openBody(), `fake body ${CANARY} last edit`)
  })

  // the real win+l and sleep are left for the hand test, these fire the same powerMonitor events
  for (const event of ['lock-screen', 'suspend']) {
    await step(`powerMonitor ${event} locks`, async () => {
      await expectLock(() => powerMonitor.emit(event))
      await unlockWith(PW)
    })
  }

  await step('win+l while the password is being checked still ends locked', async () => {
    await expectLock(() => js('api.lock()'))
    await js(set('unlock-password', PW))
    await js(click('unlock-submit'))
    await sleep(50)
    // the kdf blocks main, so the event lands either inside the unlock (refused with 'locked') or right
    // after it (a full lock). both must end on the unlock screen
    powerMonitor.emit('lock-screen')
    await sleep(2500)
    await until(onUnlockScreen, 'the unlock screen')
    assert.equal(session.isUnlocked(), false)
    await unlockWith(PW)
  })

  // minimizing a hidden window would put it on the taskbar, so the window events are emitted instead.
  // the first timer would fire at 30 s, the second one, started at 10 s, at 40 s
  await step('minimized 30 seconds locks, restoring before that cancels it', async () => {
    win.emit('minimize')
    await sleep(5000)
    win.emit('restore')
    await sleep(5000)
    win.emit('minimize')
    await sleep(26000)
    assert.equal(session.isUnlocked(), true, 'the first timer was not cancelled by restore')
    await expectLock(() => sleep(6000))
    win.emit('restore')
    await unlockWith(PW)
  })

  await step('blur does not lock', async () => {
    win.emit('blur')
    await sleep(500)
    assert.equal(session.isUnlocked(), true)
  })

  await step('idle for the set minutes locks', async () => {
    idleSeconds = 4 * 60
    await sleep(11000)
    assert.equal(session.isUnlocked(), true, 'locked before the idle time was reached')
    idleSeconds = 5 * 60
    await expectLock(() => sleep(0))
    idleSeconds = 0
    await unlockWith(PW)
  })

  await step('the titlebar [lock] button locks', async () => {
    await expectLock(() => js(click('btn-lock')))
    await unlockWith(PW)
  })

  await step('the default hotkey is registered and locks', async () => {
    assert.deepEqual([...hotkeys.keys()], [DEFAULTS.hotkey])
    await expectLock(() => hotkeys.get(DEFAULTS.hotkey)())
    await unlockWith(PW)
  })

  await step('settings: a hotkey pressed in the box replaces the old one, a taken one is refused', async () => {
    await js(`(() => {
      const press = (code) => document.getElementById('set-hotkey').dispatchEvent(new KeyboardEvent('keydown', { code, key: code, ctrlKey: true, altKey: true, shiftKey: true, bubbles: true }))
      press('F23')
    })()`)
    await until(async () => saved().hotkey === 'Ctrl+Alt+Shift+F23', 'the hotkey in settings.json')
    assert.deepEqual([...hotkeys.keys()], ['Ctrl+Alt+Shift+F23'])
    assert.equal(real.isRegistered('Ctrl+Alt+Shift+F23'), true, 'windows does not have it')
    await until(async () => (await js(`document.getElementById('set-hotkey-note').textContent`)).startsWith('works'), 'the active note')

    await js(`document.getElementById('set-hotkey').dispatchEvent(new KeyboardEvent('keydown', { code: 'F21', key: 'F21', ctrlKey: true, altKey: true, shiftKey: true, bubbles: true }))`)
    await until(async () => (await js(`document.getElementById('toast-container').textContent`)).includes('another app'), 'the taken toast')
    assert.equal(await js(`document.getElementById('set-hotkey').value`), 'Ctrl+Alt+Shift+F23')
    assert.equal(saved().hotkey, 'Ctrl+Alt+Shift+F23')
    assert.deepEqual([...hotkeys.keys()], ['Ctrl+Alt+Shift+F23'])
    assert.equal(lockTriggers.hotkey(), 'Ctrl+Alt+Shift+F23')
    await expectLock(() => hotkeys.get('Ctrl+Alt+Shift+F23')())
    await unlockWith(PW)
  })

  await step('settings: idle minutes and clipboard seconds are saved, a bad value is put back', async () => {
    await js(`(() => { const el = document.getElementById('set-idle'); el.value = '2'; el.dispatchEvent(new Event('change')) })()`)
    await until(async () => saved().idleMinutes === 2, 'idle minutes in settings.json')
    await js(`(() => { const el = document.getElementById('set-idle'); el.value = '0'; el.dispatchEvent(new Event('change')) })()`)
    await until(async () => (await js(`document.getElementById('set-idle').value`)) === '2', 'the idle box put back')
    await js(`(() => { const el = document.getElementById('set-clip'); el.value = '45'; el.dispatchEvent(new Event('change')) })()`)
    await until(async () => saved().clipboardSeconds === 45, 'clipboard seconds in settings.json')
    assert.equal(saved().idleMinutes, 2)

    idleSeconds = 119
    await sleep(11000)
    assert.equal(session.isUnlocked(), true, 'locked before 2 minutes')
    idleSeconds = 120
    await expectLock(() => sleep(0))
    idleSeconds = 0
  })

  await step('settings: refused while locked, and settings.json holds no note text', async () => {
    assert.equal(session.isUnlocked(), false, 'the step before ends locked')
    await until(onUnlockScreen, 'the unlock screen')
    assert.deepEqual(await js(`api.setSettings({ idleMinutes: 20 })`), { error: 'locked' })
    const raw = fs.readFileSync(settingsFile, 'utf8')
    assert.deepEqual(Object.keys(JSON.parse(raw)).sort(), ['clipboardSeconds', 'hotkey', 'idleMinutes'])
    assert.equal(raw.includes(CANARY) || raw.includes('fake'), false)
    await unlockWith(PW)
  })

  await step('screenshots: the switch shows awa until the next lock, is refused while locked and never saved', async () => {
    const blank = () => win.isContentProtected()
    const markHidden = () => js(`document.getElementById('btn-visible').classList.contains('hidden')`)
    assert.equal(blank(), true, 'not blank after unlock')
    await js(click('set-visible'))
    await until(async () => !blank() && !(await markHidden()), 'awa visible with its titlebar mark')
    await js(click('btn-visible'))
    await until(async () => blank() && (await markHidden()), 'the titlebar mark making awa blank again')
    assert.deepEqual(await js(`api.setVisible('yes')`), { error: 'invalid' })

    // asked for in the same breath as a lock: the lock has started, so it is refused
    await js(click('set-visible'))
    await until(async () => !blank(), 'awa visible again')
    const pid = wc().getOSProcessId()
    await js(`(api.lock(), api.setVisible(true), 0)`).catch(() => {})
    await until(async () => wc().getOSProcessId() !== pid && (await onUnlockScreen()), 'the unlock screen')
    assert.deepEqual(visibleAnswers.at(-1), { error: 'locked' })
    assert.equal(blank(), true, 'still visible after the lock')
    assert.deepEqual(await js(`api.setVisible(true)`), { error: 'locked' })
    assert.equal(blank(), true)
    assert.equal(await markHidden(), true)
    assert.deepEqual(Object.keys(saved()).sort(), ['clipboardSeconds', 'hotkey', 'idleMinutes'])

    // as if something had switched it on while locked: the unlock itself makes awa blank again
    win.setContentProtection(false)
    await unlockWith(PW)
    assert.equal(blank(), true, 'not blank after unlocking again')

    // a page that loads again while unlocked starts blank
    await js(click('set-visible'))
    await until(async () => !blank(), 'awa visible before the reload')
    wc().reload()
    await until(async () => blank() && (await markHidden()) && (await js(`!document.body.classList.contains('locked')`)), 'a blank reloaded page')
  })

  await step('import: a fake standard notes backup adds its notes once, and a lock stops it', async () => {
    // fake data only, shaped like a decrypted standard notes backup. old dates and no pin, so the canary
    // note stays the one that opens first
    const snFile = path.join(userData, 'fake standard notes backup.txt')
    const sn = (uuid, content) => ({ uuid, content_type: 'Note', created_at: '2024-01-01T00:00:00.000Z', updated_at: '2024-01-02T00:00:00.000Z', content: { text: 'fake text', references: [], ...content } })
    fs.writeFileSync(snFile, JSON.stringify({ version: '004', items: [
      sn('n1', { title: 'fake imported one' }),
      sn('n2', { title: 'fake imported two' }),
      sn('n3', { title: 'fake trashed', trashed: true }),
      sn('n4', { title: 'fake rich', noteType: 'super' }),
      { uuid: 't1', content_type: 'Tag', content: { title: 'fake tag', references: [{ uuid: 'n1', content_type: 'Note' }] } },
    ] }))
    const result = () => js(`document.getElementById('set-import-result').textContent`)
    const before = session.listNotes().length

    pickFile = async () => ({ canceled: false, filePaths: [snFile] })
    await js(click('set-import'))
    await until(async () => (await result()).startsWith('2 added'), 'the import result')
    assert.match(await result(), /1 in the trash left out/)
    assert.match(await result(), /fake rich \(super note\)/)
    await until(async () => (await js(`document.getElementById('note-list').children.length`)) === before + 2, 'the imported notes listed')
    const added = session.listNotes().slice(before)
    assert.deepEqual(added.map((n) => [n.title, n.tags]), [['fake imported one', ['fake tag']], ['fake imported two', []]])

    await js(click('set-import'))
    await until(async () => (await result()).startsWith('0 added, 2 already here'), 'the second import adding nothing')
    assert.equal(session.listNotes().length, before + 2)
    pickFile = async () => ({ canceled: true, filePaths: [] })
    assert.deepEqual(await js(`api.importNotes()`), { ok: true, canceled: true })

    // a lock while the picker is open wins, the file picked after it is not read
    let release = null
    pickFile = () => new Promise((r) => { release = () => r({ canceled: false, filePaths: [snFile] }) })
    js(click('set-import')).catch(() => {})
    await until(() => release, 'the picker open')
    assert.deepEqual(await js(`api.importNotes()`), { error: 'busy' }, 'a second picker while one is open')
    const answered = importAnswers.length
    fs.writeFileSync(snFile, '{"items":[{"content_type":"Note","uuid":"n9","content":{"title":"fake late","text":""}}]}')
    await expectLock(() => js('api.lock()'))
    release()
    await until(() => importAnswers.length > answered, 'the import answer')
    assert.deepEqual(importAnswers.at(-1), { error: 'locked' })

    const picked = picks
    assert.deepEqual(await js(`api.importNotes()`), { error: 'locked' })
    assert.equal(picks, picked, 'the picker opened while locked')
    await unlockWith(PW)
    assert.equal(session.listNotes().length, before + 2)
    assert.equal(await openBody(), `fake body ${CANARY} last edit`)
  })

  await step('archive: a note tagged archived leaves the main list, its tag and search still find it', async () => {
    const listText = () => js(`document.getElementById('note-list').textContent`)
    const count = () => js(`document.getElementById('note-count').textContent`)
    const press = (selector) => js(`document.querySelector(${JSON.stringify(selector)}).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
    const key = (k) => js(`document.getElementById('tag-input').dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, bubbles: true }))`)
    const { id } = session.listNotes().find((n) => n.title === 'fake imported two')
    assert.doesNotMatch(await count(), /archived/)

    await press(`.note-item[data-id="${id}"]`)
    await js(set('tag-input', 'Archived'))
    await key('Enter')
    await until(async () => !(await listText()).includes('fake imported two'), 'the note gone from the main list')
    await until(async () => session.listNotes().find((n) => n.id === id).tags.includes('Archived'), 'the tag saved in main')
    assert.match(await count(), /, 1 archived$/)
    assert.match(await listText(), /fake imported one/)

    await press('.tag-item[data-tag="archived"]')
    await until(async () => (await listText()).includes('fake imported two'), 'the note under its tag')
    await press('.tag-item[data-tag="archived"]')
    await until(async () => !(await listText()).includes('fake imported two'), 'the main list again')

    await js(set('note-search', 'imported two'))
    await until(async () => (await listText()).includes('fake imported two'), 'the note in search')
    await js(set('note-search', ''))
    await until(async () => !(await listText()).includes('fake imported two'), 'the main list after search')

    // still the open note, so taking the tag off brings it back
    await key('Backspace')
    await until(async () => (await listText()).includes('fake imported two'), 'the note back in the main list')
    assert.doesNotMatch(await count(), /archived/)
  })

  await step('a renderer that dies on its own locks awa and the page comes back', async () => {
    await expectLock(() => wc().forcefullyCrashRenderer())
    // and again while locked: the page is loaded again, awa stays locked
    await sleep(5500)
    const pid = wc().getOSProcessId()
    wc().forcefullyCrashRenderer()
    await until(async () => wc().getOSProcessId() !== pid && (await onUnlockScreen()), 'the page after a crash while locked')
    await unlockWith(PW)
  })

  await step('change password: a wrong current one is refused, then only the new one unlocks', async () => {
    const NEW = 'e2e password two'
    const fill = (current, next, again) =>
      js(`${set('pass-old', current)}; ${set('pass-new', next)}; ${set('pass-confirm', again)}; ${click('pass-submit')}`)
    const passError = () => js(`document.getElementById('pass-error').textContent`)
    await fill('not the password', NEW, NEW)
    await until(async () => (await passError()) === 'the current password is wrong', 'the wrong password error')
    await fill(PW, NEW, `${NEW} typo`)
    assert.equal(await passError(), 'the two new passwords are not the same')
    await fill(PW, NEW, NEW)
    await until(async () => (await js(`document.getElementById('toast-container').textContent`)).includes('password changed'), 'the changed toast')
    assert.equal(await js(`['pass-old', 'pass-new', 'pass-confirm'].map((id) => document.getElementById(id).value).join('')`), '')
    await expectLock(() => js(click('btn-lock')))
    await js(set('unlock-password', PW))
    await js(click('unlock-submit'))
    await until(async () => (await js(`document.getElementById('unlock-error').textContent`)) === 'wrong password', 'the old password refused')
    await unlockWith(NEW)
    // the archive step edited a fake note last, so the canary note is no longer the one that opens first
    assert.ok(session.listNotes().some((n) => n.body === `fake body ${CANARY} last edit`), 'the canary note after the change')
  })

  // every lock kills a renderer on purpose, that must not leave a crash dump with note text behind
  await step('the killed renderers left no crash dump', async () => {
    const dumps = fs.readdirSync(userData, { recursive: true }).filter((f) => /\.(dmp|pma)$/i.test(f))
    assert.deepEqual(dumps, [])
  })
}

// nothing may outlive the run, a stuck step ends the whole thing
setTimeout(() => {
  console.error('e2e: overall timeout')
  app.exit(2)
}, 10 * 60 * 1000).unref()

// will-quit in main.js runs first and must have given every hotkey back
app.on('quit', () => {
  const left = [...hotkeys.keys(), ...[...REAL].filter((k) => real.isRegistered(k))]
  if (left.length) failed = true
  console.log(left.length ? `not ok - quit left hotkeys registered: ${left.join(', ')}` : 'ok - quit gave every hotkey back')
  app.exit(failed ? 1 : 0)
})

import('../../main.js')
  .then(() => app.whenReady())
  .then(run)
  .catch((e) => {
    failed = true
    results.push(`not ok - setup: ${e.message}`)
  })
  .finally(() => {
    console.log(results.join('\n'))
    app.quit()
  })
