// checks dist/awa-install.zip (`npm run test:install`, after `npm run pack` and `npm run zip`). the zip is extracted
// to a throwaway folder and marked as downloaded, then install.ps1 runs with APPDATA, LOCALAPPDATA, the start menu
// and the desktop all pointed at throwaway folders: install, start the installed awa hidden through test/e2e/packed.js,
// update over a running awa, uninstall. no real shortcut, install folder or vault is ever touched
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const here = path.dirname(fileURLToPath(import.meta.url))
const zip = path.resolve(here, '../../dist/awa-install.zip')
if (!fs.existsSync(zip)) {
  console.error('no dist/awa-install.zip, run npm run pack and npm run zip first')
  process.exit(1)
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'awa-install-'))
const fakeAppData = path.join(work, 'roaming')
const fakeLocal = path.join(work, 'local')
const target = path.join(fakeLocal, 'Programs', 'awa')
const startMenu = path.join(work, 'startmenu')
const desktop = path.join(work, 'desktop')
const bundle = path.join(work, 'zip', 'awa-install')
const exe = path.join(target, 'awa.exe')
// stands in for the vault, install and uninstall must leave it as it is
const fakeVault = path.join(fakeAppData, 'awa', 'vault.awa')

const realVault = path.join(process.env.APPDATA, 'awa')
const snapshot = () =>
  fs.existsSync(realVault)
    ? fs.readdirSync(realVault, { recursive: true }).map((f) => `${f} ${fs.statSync(path.join(realVault, f)).mtimeMs}`).sort().join('\n')
    : 'none'
const before = snapshot()

const env = { ...process.env, APPDATA: fakeAppData, LOCALAPPDATA: fakeLocal }
delete env.ELECTRON_RUN_AS_NODE
const ps = (command) => spawnSync('powershell', ['-NoProfile', '-Command', command], { env, encoding: 'utf8', windowsHide: true })
function install(...args) {
  const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(bundle, 'install.ps1'), '-Target', target, '-StartMenuDir', startMenu, '-DesktopDir', desktop, ...args], { env, encoding: 'utf8', windowsHide: true })
  return { code: r.status, out: `${r.stdout}${r.stderr}` }
}
const zoneMarked = (dir) => ps(`@(Get-ChildItem '${dir}' -Recurse -File | Where-Object { Get-Item $_.FullName -Stream Zone.Identifier -ErrorAction SilentlyContinue }).Count`).stdout.trim()
const linkTarget = (lnk) => ps(`(New-Object -ComObject WScript.Shell).CreateShortcut('${lnk}').TargetPath`).stdout.trim()

let ok = false
let sleeper
try {
  fs.mkdirSync(path.dirname(fakeVault), { recursive: true })
  fs.writeFileSync(fakeVault, 'fake vault')
  const r = ps(`Expand-Archive -LiteralPath '${zip}' -DestinationPath '${path.dirname(bundle)}'`)
  assert.equal(r.status, 0, r.stderr)
  for (const f of ['install.cmd', 'install.ps1', 'uninstall.cmd', 'INSTALL.txt', 'awa-win32-x64/awa.exe', 'awa-win32-x64/resources/app.asar']) {
    assert.ok(fs.existsSync(path.join(bundle, f)), `zip holds ${f}`)
  }
  // what a browser download leaves on every extracted file
  ps(`Get-ChildItem '${bundle}' -Recurse -File | ForEach-Object { Set-Content -LiteralPath $_.FullName -Stream Zone.Identifier -Value "[ZoneTransfer]\`r\`nZoneId=3" }`)
  assert.notEqual(zoneMarked(bundle), '0', 'the extracted files carry the download mark')

  let res = install('-Desktop', 'y')
  assert.equal(res.code, 0, res.out)
  assert.ok(fs.existsSync(exe), 'awa.exe installed')
  assert.equal(zoneMarked(target), '0', 'no installed file keeps the download mark')
  assert.equal(linkTarget(path.join(startMenu, 'awa.lnk')).toLowerCase(), exe.toLowerCase(), 'start menu shortcut points at awa.exe')
  assert.equal(linkTarget(path.join(desktop, 'awa.lnk')).toLowerCase(), exe.toLowerCase(), 'desktop shortcut points at awa.exe')
  console.log('ok install')

  // the installed awa, started hidden with a throwaway userData and fake notes, never with its own window
  const packed = spawnSync(process.execPath, [path.join(here, 'packed.js')], { env: { ...process.env, AWA_PACKED_DIR: target }, stdio: 'inherit' })
  assert.equal(packed.status, 0, 'the installed awa starts, makes a vault, unlocks it and refuses debug flags')
  console.log('ok installed awa starts')

  // update over a running awa: an awa.exe that runs as plain node and just waits, no window. it has to be closed
  sleeper = spawn(exe, ['-e', 'setTimeout(() => {}, 120000)'], { env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'ignore' })
  await new Promise((r) => setTimeout(r, 1500))
  const exited = new Promise((r) => sleeper.on('exit', r))
  res = install('-Desktop', 'n')
  assert.equal(res.code, 0, res.out)
  assert.match(res.out, /closing the running awa/)
  await exited
  assert.ok(fs.existsSync(exe), 'awa.exe still installed after the update')
  assert.ok(!fs.existsSync(path.join(desktop, 'awa.lnk')), 'n removes the desktop shortcut')
  assert.ok(!fs.existsSync(`${target}.new`), 'no staging folder left')
  console.log('ok update over a running awa')

  // the app folder may never be the vault or hold it, and a folder that is not an awa install is never deleted
  const stranger = path.join(work, 'stranger')
  fs.mkdirSync(stranger)
  fs.writeFileSync(path.join(stranger, 'keep.txt'), 'x')
  for (const t of [path.join(fakeAppData, 'awa'), path.join(fakeAppData, 'awa', 'sub'), fakeAppData, stranger]) {
    const r2 = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(bundle, 'install.ps1'), '-Target', t, '-StartMenuDir', startMenu, '-DesktopDir', desktop, '-Desktop', 'n'], { env, encoding: 'utf8', windowsHide: true })
    assert.notEqual(r2.status, 0, `refuses ${t}`)
  }
  assert.ok(fs.existsSync(path.join(stranger, 'keep.txt')))
  console.log('ok refuses the vault and foreign folders')

  res = install('-Uninstall')
  assert.equal(res.code, 0, res.out)
  assert.ok(!fs.existsSync(target), 'app folder removed')
  assert.ok(!fs.existsSync(path.join(startMenu, 'awa.lnk')), 'start menu shortcut removed')
  assert.match(res.out, /your notes are still in/)
  console.log('ok uninstall')

  assert.equal(fs.readFileSync(fakeVault, 'utf8'), 'fake vault', 'the (fake) vault is untouched')
  assert.equal(snapshot(), before, 'the real vault folder is untouched')
  console.log('ok vault untouched')
  ok = true
} catch (e) {
  console.error(e.message)
} finally {
  if (sleeper && sleeper.exitCode === null) sleeper.kill()
  await new Promise((r) => setTimeout(r, 500))
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 5 })
}
process.exit(ok ? 0 : 1)
