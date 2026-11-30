// entry of a throwaway copy of the packed awa, put there by test/e2e/packed.js in front of the real main.js.
// the window is never shown, userData is a throwaway folder with fake notes, and every request is recorded
import { app, BrowserWindow, globalShortcut, powerMonitor, session } from 'electron'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const results = []
let failed = false

// a packed electron shows an error box for a main process error, here it is printed and awa exits
const die = (e) => {
  failed = true
  console.error(e)
  console.log(results.join('\n'))
  app.exit(1)
}
process.on('uncaughtException', die)
process.on('unhandledRejection', die)

// only ever a throwaway folder under the temp folder, never a real vault
const userData = process.env.AWA_E2E_USER_DATA
const stage = process.env.AWA_E2E_STAGE
const CANARY = process.env.AWA_E2E_CANARY
const { AWA_E2E_NETLOG: netlog, AWA_E2E_DONE: done } = process.env
if (!userData || !path.resolve(userData).startsWith(path.join(os.tmpdir(), 'awa-e2e-')) || !['create', 'unlock', 'debug'].includes(stage) || !CANARY || !netlog || !done) {
  throw new Error('start this through test/e2e/packed.js')
}
const PW = 'packed password one'
// chromium's own log of the network service from process start, test/e2e/packed.js reads it after exit
app.commandLine.appendSwitch('log-net-log', netlog)
app.commandLine.appendSwitch('net-log-capture-mode', 'Everything')

// main.js pins userData and shows its window when ready. both are bent here, before main.js loads
const setPath = app.setPath.bind(app)
app.setPath = (name, p) => setPath(name, name === 'userData' ? userData : p)
for (const m of ['show', 'showInactive', 'focus']) BrowserWindow.prototype[m] = function () {}
// the real idle time of whoever sits at the pc must not lock in the middle of a step
powerMonitor.getSystemIdleTime = () => 0
// the lock hotkey is never registered, the run takes no keys from whoever uses the pc
globalShortcut.register = () => true
globalShortcut.unregister = () => {}
globalShortcut.unregisterAll = () => {}

// main.js sets its request filter when ready. this runs first and wraps it, so every request and its answer is seen
const seen = []
app.whenReady().then(() => {
  const wr = session.defaultSession.webRequest
  const onBefore = wr.onBeforeRequest.bind(wr)
  wr.onBeforeRequest = (fn) =>
    onBefore((details, cb) =>
      fn(details, (res) => {
        seen.push({ url: details.url, cancel: Boolean(res?.cancel) })
        cb(res)
      }),
    )
})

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
    results.push(`ok - ${stage}: ${name}`)
  } catch (e) {
    failed = true
    results.push(`not ok - ${stage}: ${name}: ${e.message.replace(/\s+/g, ' ')}`)
  }
}

let win
const js = (code) =>
  Promise.race([win.webContents.executeJavaScript(code), sleep(3000).then(() => Promise.reject(new Error('page did not answer')))])
const set = (id, value) => `(() => { const el = document.getElementById(${JSON.stringify(id)}); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input')) })()`
const click = (id) => `document.getElementById(${JSON.stringify(id)}).click()`
const onUnlockScreen = () =>
  js(`document.body.classList.contains('locked') && !document.getElementById('unlock-screen').classList.contains('hidden') && document.getElementById('unlock-submit').textContent !== ''`)
const pageHas = async (text) =>
  (await js(`document.documentElement.outerHTML + [...document.querySelectorAll('input, textarea')].map((el) => el.value).join('')`)).includes(text)
const vaultTime = () => fs.statSync(path.join(userData, 'vault.awa')).mtimeMs

async function run() {
  await until(async () => (win = BrowserWindow.getAllWindows()[0]) && (await onUnlockScreen()), 'the unlock screen')

  await step('runs as the packed exe from its app.asar, on the throwaway userData', () => {
    assert.equal(app.isPackaged, true)
    assert.match(app.getAppPath(), /[\\/]resources[\\/]app\.asar$/)
    assert.equal(path.basename(process.execPath).toLowerCase(), 'awa.exe')
    assert.equal(path.resolve(app.getPath('userData')), path.resolve(userData))
  })

  if (stage === 'create') {
    await step('first start: create a vault and a fake note, the autosave writes it', async () => {
      assert.equal(fs.existsSync(path.join(userData, 'vault.awa')), false)
      await js(set('unlock-password', PW))
      await js(set('unlock-confirm', PW))
      await js(click('unlock-submit'))
      await until(() => js(`!document.body.classList.contains('locked')`), 'unlocked after create')
      await js(click('note-new'))
      await until(() => js(`!document.getElementById('editor').classList.contains('hidden')`), 'the editor')
      await js(set('note-title', 'fake note'))
      await sleep(1500)
      const before = vaultTime()
      await js(set('note-body', `fake body ${CANARY}`))
      await until(() => vaultTime() !== before, 'the autosave of the body')
    })
  } else {
    await step('second start: a wrong password is refused', async () => {
      await js(set('unlock-password', 'not the password'))
      await js(click('unlock-submit'))
      await until(async () => (await js(`document.getElementById('unlock-error').textContent`)) === 'wrong password', 'the wrong password error')
    })
    await step('second start: the right password opens the vault the first start made', async () => {
      await js(set('unlock-password', PW))
      await js(click('unlock-submit'))
      await until(() => js(`!document.body.classList.contains('locked') && document.getElementById('note-list').children.length > 0`), 'notes after unlock')
      assert.equal(await js(`document.getElementById('note-body').value`), `fake body ${CANARY}`)
    })
    await step('lock goes back to the unlock screen with no note text in the page', async () => {
      const pid = win.webContents.getOSProcessId()
      await js('api.lock()')
      await until(async () => win.webContents.getOSProcessId() !== pid && (await onUnlockScreen()), 'a reloaded unlock screen')
      assert.equal(await pageHas(CANARY), false)
    })
  }

  await step('the window was never shown', () => assert.equal(win.isVisible(), false))

  await step('the page only asked for awa own files', async () => {
    assert.ok(seen.some((r) => r.url.endsWith('/renderer/index.html')), 'the request filter was not seen, so this proves nothing')
    const other = seen.filter((r) => !r.url.startsWith('file:') || r.cancel)
    assert.deepEqual(other, [])
  })
}

if (stage === 'debug') {
  // started with a debug flag: main.js must exit with 1 on its own. still alive a moment after ready = it did not
  setTimeout(() => app.exit(3), 5000)
} else {
  // nothing may outlive the run, a stuck step ends the whole thing
  setTimeout(() => die(new Error('packed e2e: overall timeout')), 2 * 60 * 1000).unref()
  // will-quit in main.js saves and drops the key first. the marker tells packed.js every step ran and passed
  app.on('quit', () => {
    if (!failed) fs.writeFileSync(done, 'ok')
    app.exit(failed ? 1 : 0)
  })
}

// awaited, so electron holds ready until main.js has set userData and its switches
await import('./main.js')
if (stage !== 'debug') {
  app.whenReady()
    .then(run)
    .catch((e) => {
      failed = true
      results.push(`not ok - ${stage}: setup: ${e.message}`)
    })
    .finally(() => {
      console.log(results.join('\n'))
      app.quit()
    })
}
