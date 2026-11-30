import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as c from '../lib/crypto.js'
import { KDF_DEFAULTS } from '../lib/crypto.js'
import * as vault from '../lib/vault.js'

const FAST = { ...KDF_DEFAULTS, memKiB: 8 * 1024, passes: 1 }
const PW = 'correct horse battery'
const MARKER = 'plaintext marker 4f2a'
const note = (body) => ({ notes: [{ id: 'n1', title: 'title', body, tags: ['t'], pinned: false }] })

let dir
let f
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'awa-test-'))
  f = vault.files(dir)
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

const code = (fn) => fn.then(() => null, (e) => e.code)
const bodyOf = async (d) => (await vault.open(d, PW)).data.notes[0].body
const flip = (file, at) => {
  const buf = fs.readFileSync(file)
  buf[at < 0 ? buf.length + at : at] ^= 1
  fs.writeFileSync(file, buf)
}

// opens one backup on its own by copying it into a fresh folder as vault.awa
async function openCopy(file) {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'awa-copy-'))
  try {
    fs.copyFileSync(file, path.join(other, vault.FILE))
    return await bodyOf(other)
  } finally {
    fs.rmSync(other, { recursive: true, force: true })
  }
}

test('create then open round trip', async () => {
  const body = `${MARKER} ünïcödé 🗒`
  await vault.create(dir, PW, note(body), FAST)
  const opened = await vault.open(dir, PW)
  assert.equal(opened.source, vault.FILE)
  assert.equal(opened.data.notes[0].body, body)
  assert.equal(opened.key.length, 32)
  assert.deepEqual(fs.readdirSync(dir), [vault.FILE])
})

test('create refuses to overwrite a vault, open says missing when there is none', async () => {
  assert.equal(await code(vault.open(dir, PW)), 'missing')
  assert.equal(await vault.hasVault(dir), false)
  await vault.create(dir, PW, note('a'), FAST)
  assert.equal(await vault.hasVault(dir), true)
  assert.equal(await code(vault.create(dir, PW, note('b'), FAST)), 'exists')
  assert.equal(await bodyOf(dir), 'a')
})

test('wrong password is refused, also with backups present', async () => {
  const state = await vault.create(dir, PW, note('a'), FAST)
  for (let i = 0; i < 3; i++) await vault.save(dir, state, note(`v${i}`))
  assert.equal(await code(vault.open(dir, 'wrong password')), 'wrong-password')
  assert.equal(await code(vault.open(dir, '')), 'wrong-password')
})

test('the vault file has no readable text and the size is padded', async () => {
  const state = await vault.create(dir, PW, note(MARKER), FAST)
  const buf = fs.readFileSync(f.main)
  for (const needle of [MARKER, 'notes', 'title', '"body"']) {
    assert.ok(!buf.includes(Buffer.from(needle, 'utf8')), needle)
    assert.ok(!buf.includes(Buffer.from(needle, 'utf16le')), needle)
  }
  const small = buf.length
  await vault.save(dir, state, note('x'.repeat(2000)))
  assert.equal(fs.statSync(f.main).size, small, 'same 4 KiB bucket')
  await vault.save(dir, state, note('x'.repeat(5000)))
  assert.equal(fs.statSync(f.main).size, small + 4096, 'next bucket is 8 KiB')
})

// magic, kdf params, salt, wrapped key, data nonce, data ciphertext, data tag
const TAMPER_AT = [0, 5, 20, 40, 100, 120, -1]

test('a changed byte anywhere in vault.awa falls back to bak1 and repairs vault.awa', async () => {
  for (const at of TAMPER_AT) {
    const state = await vault.create(dir, PW, note('old'), FAST)
    await vault.save(dir, state, note('new'))
    flip(f.main, at)
    const opened = await vault.open(dir, PW)
    assert.equal(opened.source, 'vault.awa.bak1', `byte ${at}`)
    assert.equal(opened.data.notes[0].body, 'old')
    assert.ok(fs.existsSync(f.damaged), 'the broken file is kept aside')
    assert.equal((await vault.open(dir, PW)).source, vault.FILE, 'vault.awa opens again')
    fs.rmSync(dir, { recursive: true })
    fs.mkdirSync(dir)
  }
})

test('a changed byte with no backup is refused, never returns data', async () => {
  await vault.create(dir, PW, note('only'), FAST)
  const good = fs.readFileSync(f.main)
  for (const at of TAMPER_AT) {
    fs.writeFileSync(f.main, good)
    flip(f.main, at)
    assert.ok(['corrupt', 'wrong-password'].includes(await code(vault.open(dir, PW))), `byte ${at}`)
  }
})

test('damage after the key opened says corrupt, not wrong password', async () => {
  await vault.create(dir, PW, note('only'), FAST)
  flip(f.main, -1)
  assert.equal(await code(vault.open(dir, PW)), 'corrupt')
})

test('a file asking for a huge kdf cost is refused without running it', async () => {
  await vault.create(dir, PW, note('a'), FAST)
  const buf = fs.readFileSync(f.main)
  buf.writeUInt32LE(4 * 1024 * 1024, vault.HEADER_OFFSETS.memKiB)
  fs.writeFileSync(f.main, buf)
  const t = Date.now()
  assert.equal(await code(vault.open(dir, PW)), 'corrupt')
  assert.ok(Date.now() - t < 1000)
})

test('backups rotate bak1..bak5 and the oldest is dropped', async () => {
  const state = await vault.create(dir, PW, note('v0'), FAST)
  for (let i = 1; i <= 7; i++) await vault.save(dir, state, note(`v${i}`))
  assert.deepEqual(fs.readdirSync(dir).sort(), [vault.FILE, ...f.baks.map((b) => path.basename(b))])
  assert.equal(await bodyOf(dir), 'v7')
  for (let n = 1; n <= vault.BACKUPS; n++) assert.equal(await openCopy(f.bak(n)), `v${7 - n}`)
})

test('a save without rotate replaces vault.awa and leaves the backups alone', async () => {
  const state = await vault.create(dir, PW, note('v0'), FAST)
  await vault.save(dir, state, note('v1'))
  const bak1 = fs.readFileSync(f.bak(1))
  await vault.save(dir, state, note('v2'), { rotate: false })
  assert.equal(await bodyOf(dir), 'v2')
  assert.ok(fs.readFileSync(f.bak(1)).equals(bak1))
  assert.ok(!fs.existsSync(f.bak(2)))
})

test('interrupted save: half written tmp next to a good vault', async () => {
  const state = await vault.create(dir, PW, note('v0'), FAST)
  await vault.save(dir, state, note('v1'))
  fs.writeFileSync(f.tmp, fs.readFileSync(f.main).subarray(0, 50))
  assert.equal(await bodyOf(dir), 'v1')
  await vault.save(dir, state, note('v2'))
  assert.equal(await bodyOf(dir), 'v2')
  assert.ok(!fs.existsSync(f.tmp))
})

test('a finished tmp opens when vault.awa is gone, becomes vault.awa and survives the next save', async () => {
  const state = await vault.create(dir, PW, note('v0'), FAST)
  await vault.save(dir, state, note('v1'))
  fs.renameSync(f.main, f.tmp)
  const opened = await vault.open(dir, PW)
  assert.equal(opened.source, 'vault.awa.tmp')
  assert.equal(opened.data.notes[0].body, 'v1')
  assert.ok(fs.existsSync(f.main) && !fs.existsSync(f.tmp))
  await vault.save(dir, opened, note('v2'))
  assert.equal(await bodyOf(dir), 'v2')
  assert.equal(await openCopy(f.bak(1)), 'v1')
})

test('a vault.awa that can not be read falls back to bak1 but is left where it is', async () => {
  const state = await vault.create(dir, PW, note('v0'), FAST)
  await vault.save(dir, state, note('v1'))
  // a folder in its place makes the read fail with something other than ENOENT
  fs.rmSync(f.main)
  fs.mkdirSync(f.main)
  const opened = await vault.open(dir, PW)
  assert.equal(opened.source, 'vault.awa.bak1')
  assert.ok(fs.statSync(f.main).isDirectory() && !fs.existsSync(f.damaged))
})

test('a lone tmp from an unfinished first create is not a vault', async () => {
  fs.writeFileSync(f.tmp, Buffer.alloc(200))
  assert.equal(await vault.hasVault(dir), false)
  await vault.create(dir, PW, note('a'), FAST)
  assert.equal(await bodyOf(dir), 'a')
})

// opens one file on its own with this password, or answers the error code
async function openFileWith(file, password) {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'awa-copy-'))
  try {
    fs.copyFileSync(file, path.join(other, vault.FILE))
    return (await vault.open(other, password)).data.notes[0].body
  } catch (e) {
    return e.code
  } finally {
    fs.rmSync(other, { recursive: true, force: true })
  }
}

const PREFIX_BYTES = vault.HEADER_OFFSETS.salt + c.SALT_BYTES + c.NONCE_BYTES + c.KEY_BYTES + c.TAG_BYTES
const DATA_AAD = Buffer.from('AWA1data')
const keyOpens = (key, file) => {
  try {
    c.open(key, fs.readFileSync(file).subarray(PREFIX_BYTES), DATA_AAD)
    return true
  } catch {
    return false
  }
}

test('change password: only the new password opens anything, every backup keeps its own notes', async () => {
  const NEW = 'a brand new password'
  const state = await vault.create(dir, PW, note('v0'), FAST)
  for (let i = 1; i <= 3; i++) await vault.save(dir, state, note(`v${i}`))
  fs.copyFileSync(f.bak(3), f.damaged)
  const oldKey = Buffer.from(state.key)

  const next = await vault.changePassword(dir, state, note('v4'), PW, NEW, FAST)
  assert.equal(next.key.length, 32)
  assert.ok(!next.key.equals(oldKey), 'a new master key')
  assert.ok(state.key.equals(oldKey), 'the key handed in is left alone, the session zeroes it')
  assert.deepEqual(fs.readdirSync(dir).sort(), [vault.FILE, 'vault.awa.bak1', 'vault.awa.bak2', 'vault.awa.bak3', 'vault.awa.damaged'])

  assert.equal(await code(vault.open(dir, PW)), 'wrong-password')
  const opened = await vault.open(dir, NEW)
  assert.equal(opened.source, vault.FILE)
  assert.equal(opened.data.notes[0].body, 'v4')
  const expect = { [f.bak(1)]: 'v2', [f.bak(2)]: 'v1', [f.bak(3)]: 'v0', [f.damaged]: 'v0' }
  for (const [file, body] of Object.entries(expect)) {
    assert.equal(await openFileWith(file, NEW), body, path.basename(file))
    assert.equal(await openFileWith(file, PW), 'wrong-password', path.basename(file))
  }
  for (const file of [f.main, ...Object.keys(expect)]) {
    assert.equal(keyOpens(oldKey, file), false, `old key opens ${path.basename(file)}`)
    assert.equal(keyOpens(next.key, file), true, path.basename(file))
  }
  // saves go on with the new key
  await vault.save(dir, next, note('v5'))
  assert.equal((await vault.open(dir, NEW)).data.notes[0].body, 'v5')
})

test('change password: a wrong current password changes nothing on disk', async () => {
  const state = await vault.create(dir, PW, note('v0'), FAST)
  await vault.save(dir, state, note('v1'))
  const before = Object.fromEntries(fs.readdirSync(dir).map((n) => [n, fs.readFileSync(path.join(dir, n))]))
  assert.equal(await code(vault.changePassword(dir, state, note('v1'), 'not the password', 'new password 2', FAST)), 'wrong-password')
  const after = Object.fromEntries(fs.readdirSync(dir).map((n) => [n, fs.readFileSync(path.join(dir, n))]))
  assert.deepEqual(Object.keys(after), Object.keys(before))
  for (const n of Object.keys(before)) assert.ok(after[n].equals(before[n]), n)
})

test('change password: a backup that does not open with the old key is deleted', async () => {
  const state = await vault.create(dir, PW, note('v0'), FAST)
  for (let i = 1; i <= 2; i++) await vault.save(dir, state, note(`v${i}`))
  flip(f.bak(2), -1)
  await vault.changePassword(dir, state, note('v2'), PW, 'new password 3', FAST)
  assert.deepEqual(fs.readdirSync(dir).sort(), [vault.FILE, 'vault.awa.bak1'])
  assert.equal(await openFileWith(f.bak(1), 'new password 3'), 'v1')
})

const snapshot = () => Object.fromEntries(fs.readdirSync(dir).sort().map((n) => [n, fs.readFileSync(path.join(dir, n)).toString('hex')]))

test('change password: a write that fails changes nothing, and trying again keeps every backup', async () => {
  const state = await vault.create(dir, PW, note('v0'), FAST)
  for (let i = 1; i <= 2; i++) await vault.save(dir, state, note(`v${i}`))
  const before = snapshot()
  // a folder where the second backup's tmp goes: vault.awa.tmp and bak1.tmp are written, then it fails
  fs.mkdirSync(`${f.bak(2)}.tmp`)
  assert.notEqual(await code(vault.changePassword(dir, state, note('v2'), PW, 'new password 4', FAST)), null)
  fs.rmdirSync(`${f.bak(2)}.tmp`)
  assert.deepEqual(snapshot(), before, 'no file changed and no tmp is left')
  assert.equal(await code(vault.open(dir, 'new password 4')), 'wrong-password')

  await vault.changePassword(dir, state, note('v2'), PW, 'new password 4', FAST)
  assert.deepEqual(Object.keys(snapshot()), Object.keys(before))
  assert.equal(await openFileWith(f.bak(1), 'new password 4'), 'v1')
  assert.equal(await openFileWith(f.bak(2), 'new password 4'), 'v0')
})

// a read only vault.awa can not be renamed over on windows, elsewhere the rename just works
test('change password: when the last rename fails the backups are put back', { skip: process.platform !== 'win32' }, async () => {
  const state = await vault.create(dir, PW, note('v0'), FAST)
  for (let i = 1; i <= 2; i++) await vault.save(dir, state, note(`v${i}`))
  const before = snapshot()
  fs.chmodSync(f.main, 0o444)
  try {
    assert.notEqual(await code(vault.changePassword(dir, state, note('v2'), PW, 'new password 5', FAST)), null)
  } finally {
    fs.chmodSync(f.main, 0o666)
  }
  assert.deepEqual(snapshot(), before, 'backups hold their old bytes again and no tmp is left')
  assert.equal(await bodyOf(dir), 'v2')
  assert.equal(await openFileWith(f.bak(1), PW), 'v1')
})

test('change password: a file sealed under another key is left alone', async () => {
  const state = await vault.create(dir, PW, note('v0'), FAST)
  await vault.save(dir, state, note('v1'))
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'awa-other-'))
  try {
    await vault.create(other, 'some other password', note('theirs'), FAST)
    fs.copyFileSync(path.join(other, vault.FILE), f.bak(2))
  } finally {
    fs.rmSync(other, { recursive: true, force: true })
  }
  const foreign = fs.readFileSync(f.bak(2))
  await vault.changePassword(dir, state, note('v1'), PW, 'new password 6', FAST)
  assert.ok(fs.readFileSync(f.bak(2)).equals(foreign))
  assert.equal(await code(vault.open(dir, PW)), 'wrong-password')
})

test('change password: cut short before the last rename, each password opens one side and the new one cleans up', async () => {
  const state = await vault.create(dir, PW, note('v0'), FAST)
  await vault.save(dir, state, note('v1'))
  const oldMain = fs.readFileSync(f.main)
  await vault.changePassword(dir, state, note('v2'), PW, 'new password 7', FAST)
  // back to the moment before the last rename: new vault.awa.tmp, old vault.awa, backups already new
  fs.renameSync(f.main, f.tmp)
  fs.writeFileSync(f.main, oldMain)
  assert.equal((await vault.open(dir, PW)).data.notes[0].body, 'v1')
  const opened = await vault.open(dir, 'new password 7')
  assert.equal(opened.source, 'vault.awa.tmp')
  assert.equal(opened.data.notes[0].body, 'v2')
  assert.deepEqual(fs.readdirSync(dir).sort(), [vault.FILE, 'vault.awa.bak1'], 'the old vault.awa is not kept as damaged')
  assert.equal(await code(vault.open(dir, PW)), 'wrong-password')
})

test('killing a process in the middle of saving leaves a vault that opens', { timeout: 300_000 }, async (t) => {
  const child = fileURLToPath(new URL('./helpers/save-loop.js', import.meta.url))
  await vault.create(dir, PW, { gen: 0, blob: '' }, FAST)
  let runs = 0
  let midSave = 0
  // keep killing until at least 3 kills provably landed inside a save (they left a tmp file)
  while (runs < 12 || midSave < 3) {
    assert.ok(runs < 80, `only ${midSave} of ${runs} kills landed inside a save`)
    runs++
    const p = spawn(process.execPath, [child, dir, PW], { stdio: ['ignore', 'pipe', 'inherit'] })
    let saved = 0
    let pending = ''
    await new Promise((resolve) => {
      p.stdout.on('data', (chunk) => {
        const lines = (pending + chunk).split('\n')
        pending = lines.pop()
        if (!lines.length) return
        const first = saved === 0
        saved = Number(lines.at(-1))
        if (first) setTimeout(() => p.kill('SIGKILL'), Math.random() * 40)
      })
      p.on('exit', resolve)
    })
    assert.ok(saved >= 1, 'child saved at least once')
    if (fs.existsSync(f.tmp)) midSave++
    const { data } = await vault.open(dir, PW)
    assert.ok(Number.isInteger(data.gen) && data.gen >= saved, `run ${runs}: opened gen ${data.gen}, child had finished ${saved}`)
    assert.equal(data.blob.length, 2 * 1024 * 1024)
  }
  t.diagnostic(`${midSave} of ${runs} kills left a tmp file, so they landed inside a save`)
})
