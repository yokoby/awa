import { app, BrowserWindow, Menu, dialog, ipcMain, screen, session } from 'electron'
import fs from 'node:fs/promises'
import inspector from 'node:inspector'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import v8 from 'node:v8'
import vm from 'node:vm'
import * as clip from './lib/clipboard.js'
import { parse as parseStandardNotes } from './lib/import-sn.js'
import * as lockTriggers from './lib/lock.js'
import * as awaSession from './lib/session.js'
import * as settings from './lib/settings.js'
import { FILE as VAULT_FILE, VaultError } from './lib/vault.js'

const here = path.dirname(fileURLToPath(import.meta.url))

// renderer/index.html has the same policy as a meta tag, minus frame-ancestors which only works as a header.
// electron 44 does enforce this header on file:// pages
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  // no html sink (innerHTML and friends) takes a string, and no policy can be made to get around it
  "require-trusted-types-for 'script'",
  "trusted-types 'none'",
  "frame-ancestors 'none'",
].join('; ')

const served = path.join(here, 'renderer')

// on file:// pages 'self' matches every local file, so this check is what keeps the renderer inside renderer/
function ownFile(url) {
  if (!url.startsWith('file:')) return false
  try {
    const rel = path.relative(served, fileURLToPath(url))
    return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
  } catch {
    return false
  }
}

// awa has no network code. anything that is not one of its own files is cancelled
function lockDown() {
  const ses = session.defaultSession
  ses.webRequest.onBeforeRequest((details, cb) => {
    const devtools = !app.isPackaged && details.url.startsWith('devtools://')
    cb({ cancel: !(ownFile(details.url) || devtools) })
  })
  ses.webRequest.onHeadersReceived((details, cb) => {
    cb({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [CSP] } })
  })
  ses.setPermissionRequestHandler((_wc, _permission, cb) => cb(false))
  ses.setPermissionCheckHandler(() => false)
  ses.setSpellCheckerEnabled(false)
  ses.setProxy({ mode: 'direct' })
}

app.setPath('userData', path.join(app.getPath('appData'), 'awa'))

// a packed awa never runs with a debugger attached, that would hand out the key once vaults exist.
// node's own --inspect flags are not chromium switches, so argv and the inspector itself are asked too
const debugged = () =>
  ['remote-debugging-port', 'remote-debugging-pipe'].some((s) => app.commandLine.hasSwitch(s)) ||
  [...process.argv, ...process.execArgv].some((a) => a.startsWith('--inspect')) ||
  inspector.url() !== undefined
if (app.isPackaged && debugged()) app.exit(1)
if (!app.requestSingleInstanceLock()) app.exit(0)

// dns lookups do not go through webRequest, so they are switched off here
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND')
// without this chromium looks for a proxy (wpad over dhcp and dns) at startup, before setProxy in lockDown applies
app.commandLine.appendSwitch('no-proxy-server')

let win = null
let normalBounds = null

function createWindow() {
  win = new BrowserWindow({
    width: 1080,
    height: 760,
    minWidth: 800,
    minHeight: 600,
    frame: false,
    transparent: true,
    hasShadow: false,
    backgroundColor: '#00000000',
    show: false,
    title: 'awa',
    webPreferences: {
      preload: path.join(here, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  })
  // keeps awa blank in screenshots, screen shares and alt+tab previews. a page that loads again starts
  // blank too, it has no way to know what the window was set to before
  setBlank(true)
  win.webContents.on('did-start-loading', () => setBlank(true))
  // webrtc does not go through webRequest either. with this policy it gathers no candidates, so nothing is sent
  win.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
  win.once('ready-to-show', () => win.show())
  win.loadFile(path.join(served, 'index.html'))
  win.webContents.on('will-navigate', (e) => e.preventDefault())
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  // devtools only from source, never in the packed exe
  if (!app.isPackaged) {
    win.webContents.on('before-input-event', (_e, input) => {
      if (input.type === 'keyDown' && input.key === 'F12') win.webContents.toggleDevTools()
    })
  }
  lockTriggers.watch(win)
  // a renderer that died on its own leaves a blank frameless window. awa locks and loads the page again.
  // the kill inside a lock comes through here too and is left to that lock
  win.webContents.on('render-process-gone', () => {
    if (locking || flushedForQuit || !win) return
    if (awaSession.isUnlocked()) return lockNow()
    if (Date.now() - reloadedAt < 5000) return
    reloadedAt = Date.now()
    win.webContents.reload()
  })
  win.on('closed', () => { win = null })
}

// only awa's own page in its own window may talk to main
const trusted = (e) => e.sender === win?.webContents && e.senderFrame === e.sender.mainFrame
const on = (channel, fn) => ipcMain.on(channel, (e, ...args) => trusted(e) && fn(...args))
const handle = (channel, fn) => ipcMain.handle(channel, (e, ...args) => (trusted(e) ? fn(...args) : null))

// the renderer only ever gets { ok } or an error code back, never the key.
// restoredFrom names the backup that opened when vault.awa itself was damaged
const failure = (what, e) => {
  if (e instanceof VaultError) return { error: e.code }
  console.error(`${what}:`, e)
  return { error: 'failed' }
}
const outcome = (promise) =>
  promise.then(
    (source) => (source && source !== VAULT_FILE ? { ok: true, restoredFrom: source } : { ok: true }),
    (e) => failure('vault', e),
  )

// screenshots and screen shares see awa only after the owner turns that on in settings. it is never saved:
// every unlock and every lock start blank again, so it can't be left on by accident or switched on through
// settings.json while awa is locked
function setBlank(blank) {
  if (win && !win.isDestroyed()) win.setContentProtection(blank)
}

// blank before the password check and again once it passed: a call from the page that slipped in while
// the kdf ran must not carry into the new session
function opening(promise) {
  setBlank(true)
  return outcome(promise.finally(() => setBlank(true)))
}

handle('vault:status', () => awaSession.status())
handle('vault:create', (password) => opening(awaSession.create(password)))
handle('vault:unlock', (password) => opening(awaSession.unlock(password)))
handle('vault:change-password', (oldPassword, newPassword) =>
  awaSession.changePassword(oldPassword, newPassword).then(() => ({ ok: true }), (e) => failure('change password', e)),
)

// note calls answer { ok: true, ...result } or { error: code }, locked included. main validates every patch
const notesCall = (fn) => {
  try {
    return { ok: true, ...fn() }
  } catch (e) {
    return failure('notes', e)
  }
}

handle('notes:list', () => notesCall(() => ({ notes: awaSession.listNotes() })))
handle('notes:create', () => notesCall(() => ({ note: awaSession.addNote() })))
// the page already has the body it just sent, so the answer leaves it out
handle('notes:update', (id, patch) =>
  notesCall(() => {
    const { body, ...note } = awaSession.updateNote(id, patch)
    return { note }
  }),
)
handle('notes:delete', (id) => notesCall(() => awaSession.deleteNote(id)))

// the page asks for an import and never names a file: main shows the picker and reads the file itself.
// a lock while the picker is open or the file is read wins, nothing is added then
const IMPORT_MAX_BYTES = 64 * 1024 * 1024
// one picker at a time. the page has its own guard, but a page loaded again after a lock has forgotten it
let importing = false
handle('notes:import', async () => {
  if (locking || !awaSession.isUnlocked()) return { error: 'locked' }
  if (importing) return { error: 'busy' }
  importing = true
  try {
    return await importPicked()
  } finally {
    importing = false
  }
})

async function importPicked() {
  const since = lockCount
  const stillOpen = () => lockCount === since && !locking && awaSession.isUnlocked()
  const picked = await dialog.showOpenDialog(win, {
    title: 'import from standard notes',
    properties: ['openFile'],
    filters: [{ name: 'standard notes backup', extensions: ['txt', 'json'] }],
  })
  if (picked.canceled || !picked.filePaths[0]) return { ok: true, canceled: true }
  if (!stillOpen()) return { error: 'locked' }
  try {
    const file = picked.filePaths[0]
    if ((await fs.stat(file)).size > IMPORT_MAX_BYTES) return { error: 'too-big' }
    const text = await fs.readFile(file, 'utf8')
    if (!stillOpen()) return { error: 'locked' }
    const { notes, skipped, trashed, cut } = parseStandardNotes(text)
    const { added, duplicates } = await awaSession.importNotes(notes)
    return { ok: true, added, duplicates, skipped, trashed, cut }
  } catch (e) {
    if (e instanceof VaultError) return { error: e.code }
    // a code, never the message: a file error names the path
    console.error('import:', e.code ?? 'failed')
    return { error: 'failed' }
  } finally {
    // the whole file and every note in it were strings in main's heap
    collectGarbage()
  }
}

// every copy and cut in the page comes here, the page never writes the clipboard itself.
// refused once a lock has started: its clear has run already and this text would outlive it
handle('clip:copy', (text) => {
  if (locking || !awaSession.isUnlocked()) return { error: 'locked' }
  return clip.copy(text).then(
    (ok) => (ok ? { ok: true } : { error: 'invalid' }),
    (e) => {
      console.error('clipboard:', e.code ?? e.message)
      return { error: 'failed' }
    },
  )
})

// every lock trigger ends here. the page is told first so it clears the screen at once, then the last
// changes are saved, the key goes, and the page is reloaded in a new renderer process: the old process
// exits with the note text in its heap instead of keeping it until gc.
// while locked this only counts as a lock, so an unlock that is still running gives up
let locking = null
let lockCount = 0 // every lock trigger counts, so a call that waited on something can tell one came in
let keyDropped = false // the running lock is past its save and only waits for the new renderer
let reloadedAt = 0
const LOCK_SAVE_MS = 5000
const QUIT_CLIP_MS = 6000

// after a lock the dropped notes and the typed passwords are garbage in main's heap, and v8 takes its time
// (about a minute in the security test). a full gc right after the lock frees them at once
v8.setFlagsFromString('--expose-gc')
const collectGarbage = vm.runInNewContext('gc')

// the kill lands a moment later, a reload started before that would load into the dying process
async function newRenderer(wc) {
  if (!wc.isCrashed()) {
    await new Promise((resolve) => {
      const gone = () => {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        wc.removeListener('render-process-gone', gone)
        resolve()
      }, 2000)
      wc.once('render-process-gone', gone)
      wc.forcefullyCrashRenderer()
    })
  }
  if (!wc.isDestroyed()) wc.reload()
}

function lockNow() {
  lockCount += 1
  setBlank(true)
  // text copied out of awa goes on every lock, unless something else was copied since
  clip.clear()
  if (!awaSession.isUnlocked()) {
    awaSession.lock()
    return locking ?? Promise.resolve()
  }
  // unlocked again while the last lock still waits for its renderer: this is a new lock, run it after
  if (locking && keyDropped) return locking.then(lockNow)
  locking ??= (async () => {
    let saved = false
    try {
      if (win && !win.isDestroyed()) win.webContents.send('app:locked')
      // a save that hangs or keeps failing must not keep the key around, the lock wins
      saved = await Promise.race([flushWithRetries(), new Promise((r) => setTimeout(r, LOCK_SAVE_MS, false))])
    } finally {
      awaSession.lock()
      keyDropped = true
      // again, for a copy that was already on its way to the clipboard when the lock started
      clip.clear()
    }
    if (!win || win.isDestroyed()) return
    const wc = win.webContents
    if (!saved) {
      console.error('lock: the last changes could not be saved')
      wc.once('did-finish-load', () => wc.send('notes:save-failed', 'lost'))
    }
    await newRenderer(wc)
  })().finally(() => {
    locking = null
    keyDropped = false
    collectGarbage()
  })
  return locking
}

// the page can ask to lock, never to stay unlocked
on('app:lock', lockNow)

// only while unlocked, and not once a lock has started
handle('app:set-visible', (visible) => {
  if (locking || !awaSession.isUnlocked()) return { error: 'locked' }
  if (typeof visible !== 'boolean') return { error: 'invalid' }
  setBlank(!visible)
  return { ok: true, visible }
})

// hotkeyActive is false when windows gave the saved hotkey to another app
const settingsView = () => {
  const s = settings.get()
  return { ...s, hotkeyActive: s.hotkey !== '' && lockTriggers.hotkey() === s.hotkey }
}

handle('settings:get', settingsView)
// changing how awa locks needs an unlocked awa. a hotkey windows refuses is not saved
handle('settings:set', (patch) => {
  if (!awaSession.isUnlocked()) return { error: 'locked' }
  let next
  try {
    next = settings.merge(patch)
  } catch (e) {
    if (!(e instanceof settings.SettingsError)) throw e
    return { error: e.code }
  }
  const before = lockTriggers.hotkey()
  if (Object.hasOwn(patch, 'hotkey') && !lockTriggers.setHotkey(next.hotkey)) return { error: 'hotkey-taken' }
  try {
    settings.save(next)
  } catch (e) {
    console.error('settings:', e.code ?? e.message)
    lockTriggers.setHotkey(before)
    return { error: 'failed' }
  }
  lockTriggers.setIdleMinutes(next.idleMinutes)
  clip.setClearSeconds(next.clipboardSeconds)
  return { ok: true, settings: settingsView() }
})

// a transparent window always reports isMaximized() false and unmaximize() does nothing,
// so awa compares its bounds with the work area and restores the old bounds itself
function fillsScreen() {
  const bounds = win.getBounds()
  const area = screen.getDisplayMatching(bounds).workArea
  return ['x', 'y', 'width', 'height'].every((k) => Math.abs(bounds[k] - area[k]) <= 2)
}

on('win:minimize', () => win?.minimize())
on('win:maximize', () => {
  if (!win) return
  if (!fillsScreen()) {
    normalBounds = win.getBounds()
    win.maximize()
    return
  }
  if (normalBounds) win.setBounds(normalBounds)
  else {
    win.setSize(1080, 760)
    win.center()
  }
  normalBounds = null
})
on('win:close', () => win?.close())

app.on('second-instance', () => {
  if (!win) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
})
app.on('window-all-closed', () => app.quit())
// quit and lock wait for a running save to land, then drop the key. a save that fails (the file is held by
// another program) is tried a few more times first, after that the changes since the last good save are lost.
// resolves to false then
async function flushWithRetries() {
  for (let tries = 0; tries < 5; tries++) {
    if (await awaSession.flush()) return true
    await new Promise((r) => setTimeout(r, 400))
  }
  return false
}
// app.quit() is deferred with setImmediate: called from a microtask still inside will-quit, electron ignores it
let flushedForQuit = false
app.on('will-quit', (e) => {
  if (flushedForQuit) return
  e.preventDefault()
  flushedForQuit = true
  // the hotkey goes back to windows and no trigger can fire a lock into the quit
  lockTriggers.stop()
  // the clipboard keeps what awa put there after awa exits, so it is cleared on the way out. a clipboard
  // that never answers must not keep awa alive, so that wait has an end
  Promise.all([
    flushWithRetries()
      .then((saved) => saved || console.error('quit: the last changes could not be saved'))
      .finally(() => awaSession.lock()),
    Promise.race([clip.clear(), new Promise((r) => setTimeout(r, QUIT_CLIP_MS))]),
  ]).finally(() => setImmediate(() => app.quit()))
})

app.whenReady().then(() => {
  app.setAppUserModelId('awa.notes')
  // the error names a code or a file, never note text
  awaSession.init(app.getPath('userData'), {
    onSaveError: (e) => {
      console.error('autosave:', e.code ?? e.message)
      win?.webContents.send('notes:save-failed')
    },
  })
  Menu.setApplicationMenu(null)
  lockDown()
  const saved = settings.load(app.getPath('userData'))
  lockTriggers.init({ lock: lockNow, isUnlocked: awaSession.isUnlocked })
  lockTriggers.setIdleMinutes(saved.idleMinutes)
  clip.setClearSeconds(saved.clipboardSeconds)
  // a taken hotkey shows as not active in settings
  lockTriggers.setHotkey(saved.hotkey)
  createWindow()
})
