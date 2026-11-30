// checks the folder `npm run pack` made (`npm run test:packed`). a throwaway copy of it gets an app.asar that is the
// packed one plus test/e2e/packed-app.js as its entry, then its awa.exe starts with a hidden window and a throwaway
// userData: the first start makes a vault with a fake note, the second unlocks it, two more must refuse a debug flag.
// the packed folder itself and the real userData are never touched. quit the real awa first, a save of it during
// the run fails the last check
import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
// @electron/packager brings this one along
import { createPackage, extractAll } from '@electron/asar'

const here = path.dirname(fileURLToPath(import.meta.url))
// test/e2e/install.js points this at a throwaway install
const packed = path.resolve(process.env.AWA_PACKED_DIR ?? path.join(here, '../../dist/awa-win32-x64'))
const packedAsar = path.join(packed, 'resources', 'app.asar')
if (!fs.existsSync(path.join(packed, 'awa.exe')) || !fs.existsSync(packedAsar)) {
  console.error('no packed awa, run npm run pack first')
  process.exit(1)
}
if (!process.env.APPDATA) {
  console.error('APPDATA is not set, the real userData folder can not be watched')
  process.exit(1)
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'awa-packed-'))
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'awa-e2e-'))
const copy = path.join(work, 'awa-win32-x64')
const exe = path.join(copy, 'awa.exe')
const CANARY = `canary${crypto.randomBytes(8).toString('hex')}`
// outside userData, so the folder awa writes to holds only what awa put there
const netlogFile = (stage) => path.join(work, `${stage}.netlog.json`)
const doneFile = (stage) => path.join(work, `${stage}.done`)

// hard links where the volume allows it, the folder is a few hundred mb. app.asar is left out and written new
function linkTree(from, to) {
  fs.mkdirSync(to, { recursive: true })
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, entry.name)
    const b = path.join(to, entry.name)
    if (entry.isDirectory()) linkTree(a, b)
    else if (a !== packedAsar) {
      try {
        fs.linkSync(a, b)
      } catch {
        fs.copyFileSync(a, b)
      }
    }
  }
}

async function prepare() {
  linkTree(packed, copy)
  const src = path.join(work, 'app')
  extractAll(packedAsar, src)
  fs.copyFileSync(path.join(here, 'packed-app.js'), path.join(src, 'e2e-packed.js'))
  const pkg = JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8'))
  fs.writeFileSync(path.join(src, 'package.json'), JSON.stringify({ ...pkg, main: 'e2e-packed.js' }))
  await createPackage(src, path.join(copy, 'resources', 'app.asar'))
}

const powershell = (command) =>
  (spawnSync('powershell', ['-NoProfile', '-Command', command], { env: { ...process.env, AWA_E2E_EXE: exe }, encoding: 'utf8', windowsHide: true }).stdout ?? '').trim()
// every awa.exe started from the copy, the helper processes too. a real awa running elsewhere is not counted
const OURS = `Get-CimInstance Win32_Process -Filter "Name = 'awa.exe'" | Where-Object { $_.ExecutablePath -eq $env:AWA_E2E_EXE }`
const running = () => powershell(`@(${OURS}).Count`)
const killOurs = () => powershell(`${OURS} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`)

async function gone(ms = 10000) {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (running() === '0') return true
    await new Promise((r) => setTimeout(r, 250))
  }
  return false
}

function start(stage, args = []) {
  const env = { ...process.env, AWA_E2E_USER_DATA: userData, AWA_E2E_STAGE: stage, AWA_E2E_CANARY: CANARY, AWA_E2E_NETLOG: netlogFile(stage), AWA_E2E_DONE: doneFile(stage) }
  // with this set the exe runs as plain node
  delete env.ELECTRON_RUN_AS_NODE
  return new Promise((resolve) => {
    const child = spawn(exe, args, { env, stdio: 'inherit' })
    // packed-app.js gives up on its own after 2 minutes, this is for an awa that hangs past that
    const kill = setTimeout(killOurs, 3 * 60 * 1000)
    const end = (code) => {
      clearTimeout(kill)
      resolve(code)
    }
    child.on('error', (e) => end(`no start: ${e.code ?? e.message}`))
    child.on('exit', (code) => end(code ?? 'killed'))
  })
}

// the real vault folder, compared before and after: names, sizes and times
const realUserData = path.join(process.env.APPDATA, 'awa')
const snapshot = () =>
  fs.existsSync(realUserData)
    ? fs.readdirSync(realUserData, { recursive: true }).map((f) => {
        const s = fs.statSync(path.join(realUserData, f))
        return `${f} ${s.size} ${s.mtimeMs}`
      }).sort().join('\n')
    : 'none'

// chromium's log of its network service, written from process start: any proxy search, lookup, socket or url
// request of chromium shows up here. it does not see node's own net modules, awa's code has none (grep the repo)
// what is left out on purpose: config reads (DNS_CONFIG_CHANGED, PROXY_CONFIG_CHANGED) and the empty session pools closing at exit
const NET_EVENTS = /^(PAC_FILE_DECIDER|WPAD_|PROXY_RESOLUTION|HOST_RESOLVER_|DNS_TRANSACTION|DOH_|TCP_CONNECT|UDP_|SSL_CONNECT|QUIC_SESSION(?!_POOL)|HTTP2_SESSION(?!_POOL)|WEBSOCKET_|(BROKERED_)?SOCKET_|URL_REQUEST_START_JOB|HTTP_TRANSACTION_)/

function networkEvents(stage) {
  const text = fs.readFileSync(netlogFile(stage), 'utf8')
  let log
  let whole = true
  try {
    log = JSON.parse(text)
  } catch {
    // cut short at exit, the last events may be missing
    whole = false
    log = JSON.parse(`${text.trimEnd().replace(/,$/, '')}]}`)
  }
  const names = Object.fromEntries(Object.entries(log.constants.logEventTypes).map(([name, id]) => [id, name]))
  const events = log.events ?? []
  return { whole, total: events.length, all: [...new Set(events.map((e) => names[e.type]))], net:events.filter((e) => NET_EVENTS.test(names[e.type])).map((e) => `${names[e.type]} ${JSON.stringify(e.params ?? {})}`) }
}

let failed = false
const report = (ok, name) => {
  if (!ok) failed = true
  console.log(`${ok ? 'ok' : 'not ok'} - ${name}`)
}
// a check that throws (a file that was never written) is that check failing, the run goes on
const check = (name, fn) => {
  try {
    report(fn(), name)
  } catch (e) {
    report(false, `${name}: ${e.message}`)
  }
}

const before = snapshot()
try {
  let prepared = true
  await prepare().catch((e) => {
    prepared = false
    report(false, `setup: ${e.message}`)
  })
  for (const stage of prepared ? ['create', 'unlock'] : []) {
    const code = await start(stage)
    report(code === 0 && fs.existsSync(doneFile(stage)), `${stage}: awa.exe ran every step and exited with ${code}`)
    // the netlog is complete only once the network process is gone too
    report(await gone(), `${stage}: every process of it ended on its own`)
    killOurs()
    check(`${stage}: the netlog is whole and nothing in it tried the network`, () => {
      const { whole, total, all, net } = networkEvents(stage)
      if (!whole || total === 0 || net.length) throw new Error(`whole ${whole}, ${total} events${net.length ? `: ${net.join(', ')}` : ''}`)
      // printed so a new kind of event is seen by whoever reads the run
      console.log(`# ${stage} netlog: ${all.join(' ')}`)
      return true
    })
    if (stage === 'create') {
      check('vault.awa holds no note text', () => {
        const vault = fs.readFileSync(path.join(userData, 'vault.awa'))
        return !vault.includes(CANARY) && !vault.includes(Buffer.from(CANARY, 'utf16le'))
      })
    }
  }
  // a packed awa started with a debug flag exits. --inspect-brk is not tried: it stops before any of awa's code
  // runs and waits for a debugger, main.js can do nothing about that one (only electron's fuses can)
  for (const flag of prepared ? ['--inspect=0', '--remote-debugging-port=0'] : []) {
    const code = await start('debug', [flag])
    report(code === 1, `started with ${flag}: awa.exe refused and exited with ${code}`)
    await gone()
    killOurs()
  }
} finally {
  const left = (await gone(3000)) ? '0' : running()
  report(left === '0', `no awa.exe left running (${left})`)
  killOurs()
  report(snapshot() === before, 'the real userData folder was not touched')
  for (const dir of [work, userData]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    } catch (e) {
      report(false, `could not remove ${path.basename(dir)}: ${e.code ?? e.message}`)
    }
  }
  process.exitCode = failed ? 1 : 0
}
