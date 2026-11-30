// end to end check of copy and cut, started by `npm run test:clip` (test/e2e/run.js clip). drives the real main.js
// with its window never shown, against the throwaway userData folder run.js made, holding fake notes.
// this one uses the real windows clipboard, so it writes it only a few times and only with random fake text.
// what was on the clipboard before is gone afterwards, the run leaves it empty. copying something else
// while it runs (about a minute) fails steps. the win+v check needs clipboard history switched on in
// windows, with it off that step says it was skipped
import { app, BrowserWindow, clipboard, globalShortcut, powerMonitor } from 'electron'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import * as session from '../../lib/session.js'

// only ever a throwaway folder under the temp folder, never a real vault
const userData = process.env.AWA_E2E_USER_DATA
if (!userData || !path.resolve(userData).startsWith(path.join(os.tmpdir(), 'awa-e2e-'))) {
  throw new Error('start this through test/e2e/run.js clip')
}
const here = path.dirname(fileURLToPath(import.meta.url))
const PW = 'e2e password one'
const fake = (what) => `fake ${what} ${crypto.randomBytes(6).toString('hex')}`
const A = fake('copied')
const B = fake('cut')
// two lines and letters outside ascii, the clear has to know this one again after windows had it
const C = `${fake('timed')}\nsecond line éà ✓`
const D = fake('replaced')
const E = fake('other app')
const S = fake('same text')
const H = fake('before a failed copy')
const F = fake('locked')
const G = fake('quit')
const BODY = `start ${A} middle ${B} end ${D} ${S} ${H} ${F} ${G}\n${C}`
const used = [A, B, C, D, E, S, H, F] // every text on the clipboard before the history check, none may be in win+v
const CLEAR_SECONDS = 5

// main.js pins userData, shows its window and takes the lock hotkey. all bent here, before main.js loads
const setPath = app.setPath.bind(app)
app.setPath = (name, p) => setPath(name, name === 'userData' ? userData : p)
for (const m of ['show', 'showInactive', 'focus']) BrowserWindow.prototype[m] = function () {}
powerMonitor.getSystemIdleTime = () => 0
globalShortcut.register = () => true
globalShortcut.unregister = () => {}
globalShortcut.unregisterAll = () => {}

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

// a step that returns a text is listed with it, as a note
async function step(name, fn) {
  try {
    const note = await fn()
    results.push(`ok - ${name}${note ? ` # ${note}` : ''}`)
    return true
  } catch (e) {
    failed = true
    results.push(`not ok - ${name}: ${e.message.replace(/\s+/g, ' ')}`)
    return false
  }
}

let win
const wc = () => win.webContents
// a call that lands while the page reloads never settles, so every call gets a deadline
const js = (code) =>
  Promise.race([wc().executeJavaScript(code), sleep(3000).then(() => Promise.reject(new Error('page did not answer')))])
const set = (id, value) => `(() => { const el = document.getElementById(${JSON.stringify(id)}); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input')) })()`
const click = (id) => `document.getElementById(${JSON.stringify(id)}).click()`
// focus the field and select the part of its value that is `text`, so the next copy or cut takes exactly that
const select = (id, text) =>
  js(`(() => { const el = document.getElementById(${JSON.stringify(id)}); el.focus(); const at = el.value.indexOf(${JSON.stringify(text)}); el.setSelectionRange(at, at + ${text.length}); return at })()`)
const body = () => js(`document.getElementById('note-body').value`)
const onUnlockScreen = () =>
  js(`document.body.classList.contains('locked') && !document.getElementById('unlock-screen').classList.contains('hidden') && document.getElementById('unlock-submit').textContent !== ''`)

// the clipboard as electron reads it. is() never puts what it read into a message: if whoever uses the pc
// copies something during the run, that must not end up in the output
const raw = () => clipboard.readText()
const holds = async (text) => (await raw()).replaceAll('\r', '') === text
const is = async (text, message) => assert.ok(await holds(text), message)

// windows' own view of the clipboard, from another process. async: that process may ask awa to render its data
const STA = ['-NoProfile', '-NonInteractive', '-STA']
const ps = (args, env = {}) =>
  promisify(execFile)('powershell.exe', [...STA, ...args], { encoding: 'utf8', timeout: 30000, env: { ...process.env, ...env } }).then((r) => r.stdout)
const FLAGS = ['CanIncludeInClipboardHistory', 'CanUploadToCloudClipboard', 'ExcludeClipboardContentFromMonitorProcessing']
const list = (names) => names.map((f) => `'${f}'`).join(',')
async function osView() {
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$d = [System.Windows.Forms.Clipboard]::GetDataObject()',
    '$r = [ordered]@{ text = [System.Windows.Forms.Clipboard]::GetText(); flags = [ordered]@{} }',
    `foreach ($f in @(${list(FLAGS)})) {`,
    '  $v = if ($d) { $d.GetData($f) }',
    '  if ($v -is [System.IO.MemoryStream]) { $r.flags[$f] = [BitConverter]::ToString($v.ToArray()) }',
    '}',
    '$r | ConvertTo-Json -Compress',
  ].join('\n')
  return JSON.parse((await ps(['-Command', script])).trim())
}

async function expectPrivate(text) {
  const view = await osView()
  assert.ok(view.text === text, 'windows does not see the text')
  for (const f of FLAGS) assert.equal(view.flags[f], '00-00-00-00', `${f} is missing`)
}

async function expectEmpty() {
  const view = await osView()
  assert.ok(view.text === '', 'text left on the clipboard')
  assert.deepEqual(view.flags, {}, 'flags left on the clipboard')
}

// another program copying something, from its own process. it sets the history and cloud flags too, so the
// run keeps its fake text out of the history of whoever uses this pc
const otherAppCopies = (text, flags = FLAGS) =>
  ps(['-Command', [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$d = New-Object System.Windows.Forms.DataObject',
    '$d.SetText($env:AWA_E2E_TEXT)',
    `foreach ($f in @(${list(flags)})) { $d.SetData($f, (New-Object System.IO.MemoryStream (,[byte[]](0,0,0,0)))) }`,
    '[System.Windows.Forms.Clipboard]::SetDataObject($d, $true)',
  ].join('\n')], { AWA_E2E_TEXT: text })

async function unlockWith(password) {
  await until(onUnlockScreen, 'the unlock screen')
  await js(set('unlock-password', password))
  await js(click('unlock-submit'))
  await until(() => js(`!document.body.classList.contains('locked') && document.getElementById('note-body').value !== ''`), 'the note after unlock')
}

async function copyOut(text) {
  await select('note-body', text)
  wc().copy()
  await until(() => holds(text), 'the copied text on the clipboard')
}

// awa copies `mine`, the other app copies right after, and what the other app put there has to outlive the clear
async function leftAlone(mine, theirs, flags) {
  const copied = Date.now()
  await copyOut(mine)
  await otherAppCopies(theirs, flags)
  try {
    assert.ok(Date.now() - copied < CLEAR_SECONDS * 1000, 'the other app was too slow, the clear had run already')
    await is(theirs, 'the other app write did not land')
    await sleep(CLEAR_SECONDS * 1000 + 1500)
    await is(theirs, 'awa cleared what another app copied')
  } finally {
    // the run put it there, so the run takes it off again
    if (await holds(theirs)) await clipboard.clear()
  }
}

let quitCopied = false

async function run() {
  await until(async () => (win = BrowserWindow.getAllWindows()[0]) && (await onUnlockScreen()), 'the create screen')

  await step('create a vault and a note with fake text', async () => {
    await js(set('unlock-password', PW))
    await js(set('unlock-confirm', PW))
    await js(click('unlock-submit'))
    await until(() => js(`!document.body.classList.contains('locked')`), 'unlocked after create')
    await js(click('note-new'))
    await until(() => js(`!document.getElementById('editor').classList.contains('hidden')`), 'the editor')
    await js(set('note-body', BODY))
  })

  await step('copy puts the selection on the clipboard with the three private flags', async () => {
    await copyOut(A)
    await expectPrivate(A)
    assert.equal(await body(), BODY, 'copy changed the note')
  })

  await step('cut puts the selection on the clipboard and takes it out of the note, main gets that edit', async () => {
    await select('note-body', B)
    wc().cut()
    await until(() => holds(B), 'the cut text on the clipboard')
    await expectPrivate(B)
    const left = BODY.replace(B, '')
    await until(async () => (await body()) === left, 'the note without the cut text')
    await until(() => session.listNotes()[0]?.body === left, 'main holding the note without the cut text')
  })

  await step('a password field and an empty selection copy nothing, main refuses what is not text', async () => {
    await js(set('pass-old', 'fake password'))
    await select('pass-old', 'fake password')
    wc().copy()
    await select('note-body', '')
    wc().copy()
    await sleep(500)
    await is(B, 'the clipboard changed')
    assert.deepEqual(await js(`api.copyText('')`), { error: 'invalid' })
    assert.deepEqual(await js(`api.copyText(42)`), { error: 'invalid' })
    assert.deepEqual(await js(`api.copyText('fake\\0text')`), { error: 'invalid' })
    await is(B, 'a refused copy changed the clipboard')
    await js(set('pass-old', ''))
  })

  await step('two lines are copied with windows line ends and emptied after the seconds set in settings', async () => {
    await js(`(() => { const el = document.getElementById('set-clip'); el.value = '${CLEAR_SECONDS}'; el.dispatchEvent(new Event('change')) })()`)
    await until(async () => (await js(`api.getSettings()`)).clipboardSeconds === CLEAR_SECONDS, 'the new clear seconds')
    // taken before the copy: the timer starts somewhere inside it
    const copied = Date.now()
    await copyOut(C)
    assert.ok((await raw()) === C.replace('\n', '\r\n'), 'the line end is not exactly \\r\\n')
    await sleep(CLEAR_SECONDS * 1000 - 1500 - (Date.now() - copied))
    await is(C, 'cleared too early')
    await until(async () => (await raw()) === '', 'the cleared clipboard', 4000)
    assert.ok(Date.now() - copied >= CLEAR_SECONDS * 1000, 'cleared before the set seconds')
    await expectEmpty()
  })

  await step('something another app copied in between is left alone', () => leftAlone(D, E))

  // one flag short is enough to not be awa's. history and cloud stay off, so this too stays out of win+v
  await step('the same text copied by another app is left alone too', () => leftAlone(S, S, FLAGS.slice(0, 2)))

  await step('a copy that fails leaves the clear of the copy before it due', async () => {
    await copyOut(H)
    const write = clipboard.write
    clipboard.write = () => Promise.reject(new Error('made to fail by the e2e run'))
    try {
      assert.deepEqual(await js(`api.copyText('fake never copied')`), { error: 'failed' })
    } finally {
      clipboard.write = write
    }
    await is(H, 'the copy before is gone')
    await until(async () => (await raw()) === '', 'the cleared clipboard', CLEAR_SECONDS * 1000 + 3000)
  })

  await step('lock empties the clipboard right away and a locked awa copies nothing', async () => {
    await copyOut(F)
    await js('api.lock()')
    // the timer would take 5 seconds
    await until(async () => (await raw()) === '', 'the cleared clipboard', 3000)
    await expectEmpty()
    await until(onUnlockScreen, 'the unlock screen')
    assert.deepEqual(await js(`api.copyText('fake while locked')`), { error: 'locked' })
    assert.ok((await raw()) === '', 'a locked awa wrote the clipboard')
    await unlockWith(PW)
  })

  await step('nothing this run copied is in win+v history', async () => {
    // history takes a moment to pick up a new clipboard
    await sleep(1500)
    const history = await ps(['-File', path.join(here, '..', '..', 'probe', 'history.ps1')])
    if (!/^status: Success/m.test(history)) return 'skipped, clipboard history is off or can not be read'
    for (const text of used) assert.equal(history.includes(text.split('\n')[0]), false, `"${text.split('\n')[0]}" is in the history`)
  })

  // checked once main.js has quit, below
  quitCopied = await step('copy right before quit', () => copyOut(G))
}

setTimeout(() => {
  console.error('e2e: overall timeout')
  app.exit(2)
}, 5 * 60 * 1000).unref()

// main.js holds the first will-quit back to save and clear, then quits again. on that second one the
// clipboard must be empty already, the copy from the last step included
let quits = 0
function afterQuit(e) {
  if (++quits < 2) return
  e.preventDefault()
  raw()
    .then((text) => {
      const ok = quitCopied && text === ''
      if (!ok) failed = true
      console.log(ok ? 'ok - quit emptied the clipboard' : `not ok - quit emptied the clipboard: ${quitCopied ? 'text left on it' : 'nothing was copied before the quit'}`)
    })
    .catch(() => {
      failed = true
      console.log('not ok - quit emptied the clipboard: the clipboard could not be read')
    })
    .finally(() => app.exit(failed ? 1 : 0))
}

import('../../main.js')
  .then(() => app.on('will-quit', afterQuit))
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
