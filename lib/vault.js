// vault.awa layout:
//   header   30 bytes   "AWA1" | kdf alg u8 | memory KiB u32le | passes u32le | lanes u8 | salt 16
//   wrapped  60 bytes   seal(passwordKey, masterKey, aad = header)
//   data     rest       seal(masterKey, padded json, aad = "AWA1data")
// header + wrapped is the "prefix", it stays the same from one save to the next.
// a password change makes a new master key and a new prefix, and seals every file again.
// only ciphertext is ever written, the tmp file included
import fs from 'node:fs/promises'
import path from 'node:path'
import * as crypto from './crypto.js'

const MAGIC = Buffer.from('AWA1')
const AT = { alg: 4, memKiB: 5, passes: 9, lanes: 13, salt: 14 }
const HEADER_BYTES = AT.salt + crypto.SALT_BYTES
const WRAP_BYTES = crypto.NONCE_BYTES + crypto.KEY_BYTES + crypto.TAG_BYTES
const PREFIX_BYTES = HEADER_BYTES + WRAP_BYTES
const DATA_AAD = Buffer.concat([MAGIC, Buffer.from('data')])
// a crafted file could name a new header in every backup, each costing a full kdf run
const MAX_DERIVES = 2

export const FILE = 'vault.awa'
export const BACKUPS = 5
export const HEADER_OFFSETS = AT

export class VaultError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

export function files(dir) {
  const main = path.join(dir, FILE)
  const bak = (n) => `${main}.bak${n}`
  return { main, tmp: `${main}.tmp`, damaged: `${main}.damaged`, bak, baks: Array.from({ length: BACKUPS }, (_, i) => bak(i + 1)) }
}

// plaintext is padded to 4 KiB, then powers of two up to 1 MiB, then whole MiBs,
// so the file size says little about how many notes there are
const MIN_PAD = 4096
const MIB = 1 << 20
const padSize = (n) => (n <= MIN_PAD ? MIN_PAD : n <= MIB ? 2 ** Math.ceil(Math.log2(n)) : Math.ceil(n / MIB) * MIB)

function pad(data) {
  const json = Buffer.from(JSON.stringify(data), 'utf8')
  const out = Buffer.alloc(padSize(json.length + 4))
  out.writeUInt32LE(json.length, 0)
  json.copy(out, 4)
  json.fill(0)
  return out
}

function unpad(buf) {
  const n = buf.readUInt32LE(0)
  if (n > buf.length - 4) throw new VaultError('corrupt')
  return JSON.parse(buf.toString('utf8', 4, 4 + n))
}

function makeHeader(kdf, salt) {
  const h = Buffer.alloc(HEADER_BYTES)
  MAGIC.copy(h, 0)
  h.writeUInt8(kdf.alg, AT.alg)
  h.writeUInt32LE(kdf.memKiB, AT.memKiB)
  h.writeUInt32LE(kdf.passes, AT.passes)
  h.writeUInt8(kdf.lanes, AT.lanes)
  salt.copy(h, AT.salt)
  return h
}

function readPrefix(buf) {
  if (buf.length < PREFIX_BYTES || !buf.subarray(0, MAGIC.length).equals(MAGIC)) throw new VaultError('corrupt')
  const kdf = { alg: buf.readUInt8(AT.alg), memKiB: buf.readUInt32LE(AT.memKiB), passes: buf.readUInt32LE(AT.passes), lanes: buf.readUInt8(AT.lanes) }
  crypto.checkKdf(kdf)
  return {
    kdf,
    salt: buf.subarray(AT.salt, HEADER_BYTES),
    header: buf.subarray(0, HEADER_BYTES),
    wrapped: buf.subarray(HEADER_BYTES, PREFIX_BYTES),
    prefix: buf.subarray(0, PREFIX_BYTES),
  }
}

function readLayout(buf) {
  if (buf.length < PREFIX_BYTES + crypto.NONCE_BYTES + crypto.TAG_BYTES) throw new VaultError('corrupt')
  return { ...readPrefix(buf), body: buf.subarray(PREFIX_BYTES) }
}

// header + the master key wrapped under a key from this password and a fresh salt
function makePrefix(password, key, kdf) {
  const salt = crypto.randomBytes(crypto.SALT_BYTES)
  const header = makeHeader(kdf, salt)
  const passwordKey = crypto.deriveKey(password, salt, kdf)
  try {
    return Buffer.concat([header, crypto.seal(passwordKey, key, header)])
  } finally {
    passwordKey.fill(0)
  }
}

const sealData = ({ key, prefix }, plain) => Buffer.concat([prefix, crypto.seal(key, plain, DATA_AAD)])

const exists = (p) => fs.access(p).then(() => true, () => false)

// a leftover tmp alone is an unfinished first create, it does not count as a vault
export async function hasVault(dir) {
  const f = files(dir)
  for (const p of [f.main, ...f.baks]) {
    if (await exists(p)) return true
  }
  return false
}

// windows can hold a file for a moment (indexer, antivirus), a rename or read then fails with EPERM or EBUSY
async function retry(fn) {
  for (let i = 0; ; i++) {
    try {
      return await fn()
    } catch (e) {
      if (i >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e
      await new Promise((r) => setTimeout(r, 20 * 2 ** i))
    }
  }
}

const ignoreMissing = (e) => {
  if (e.code !== 'ENOENT') throw e
}

async function writeDurable(file, buf) {
  const fh = await fs.open(file, 'w')
  try {
    await fh.writeFile(buf)
    await fh.sync()
  } finally {
    await fh.close()
  }
}

// state is { key, prefix } from create, open or changePassword. callers must not run two saves at once.
// vault.awa is never missing: the old one is copied to bak1, then the tmp replaces it in one rename
export async function save(dir, { key, prefix }, data, { rotate = true } = {}) {
  const f = files(dir)
  const plain = pad(data)
  const buf = sealData({ key, prefix }, plain)
  plain.fill(0)
  await writeDurable(f.tmp, buf)
  if (rotate && (await exists(f.main))) {
    for (let n = BACKUPS - 1; n >= 1; n--) await retry(() => fs.rename(f.bak(n), f.bak(n + 1))).catch(ignoreMissing)
    await retry(() => fs.copyFile(f.main, f.bak(1)))
  }
  await retry(() => fs.rename(f.tmp, f.main))
}

export async function create(dir, password, data, kdf = crypto.KDF_DEFAULTS) {
  await crypto.ready
  await fs.mkdir(dir, { recursive: true })
  if (await hasVault(dir)) throw new VaultError('exists')
  const key = crypto.randomBytes(crypto.KEY_BYTES)
  const state = { key, prefix: makePrefix(password, key, kdf) }
  try {
    await save(dir, state, data)
  } catch (e) {
    key.fill(0)
    throw e
  }
  return state
}

// the old password has to open the wrapped key in the prefix awa holds now
function checkPassword(prefix, password) {
  const p = readPrefix(prefix)
  const passwordKey = crypto.deriveKey(password, p.salt, p.kdf)
  try {
    crypto.open(passwordKey, p.wrapped, p.header).fill(0)
  } catch {
    throw new VaultError('wrong-password')
  } finally {
    passwordKey.fill(0)
  }
}

// what to do with one backup: seal its own notes again under next, drop it, or leave it alone
function reseal(buf, oldKey, oldPrefix, next) {
  let plain
  try {
    plain = crypto.open(oldKey, readLayout(buf).body, DATA_AAD)
    return { sealed: sealData(next, plain) }
  } catch {
    // the old password still opens the key in this one but its notes are broken: nothing to keep.
    // any other file belongs to another key (a change that was cut short), awa leaves it alone
    return { drop: buf.length >= PREFIX_BYTES && buf.subarray(0, PREFIX_BYTES).equals(oldPrefix) }
  } finally {
    plain?.fill(0)
  }
}

const remove = (file) => retry(() => fs.rm(file, { force: true }))

// a new salt and a new master key, so the old password and the old key open nothing left in the folder.
// vault.awa gets data, every backup (and a damaged vault.awa) keeps its own older notes sealed again.
// every new file is written next to the old one first, then the backups are renamed in, vault.awa last.
// when a step fails the backups already replaced are put back and the tmp files removed, so a failed
// change is not done at all. a crash before the last rename leaves vault.awa under the old password.
// returns the new { key, prefix }. callers must not run a save at the same time
export async function changePassword(dir, { key, prefix }, data, oldPassword, newPassword, kdf = crypto.KDF_DEFAULTS) {
  await crypto.ready
  const f = files(dir)
  // a lock while this runs zeroes the session's key, this copy is the one used
  const oldKey = Buffer.from(key)
  const oldPrefix = Buffer.from(prefix)
  const next = { key: crypto.randomBytes(crypto.KEY_BYTES), prefix: null }
  const others = []
  const replaced = []
  try {
    for (const file of [...f.baks, f.damaged]) {
      const buf = await retry(() => fs.readFile(file)).catch(ignoreMissing)
      if (buf) others.push({ file, buf })
    }
    checkPassword(oldPrefix, oldPassword)
    next.prefix = makePrefix(newPassword, next.key, kdf)
    const plain = pad(data)
    const main = sealData(next, plain)
    plain.fill(0)
    for (const o of others) Object.assign(o, reseal(o.buf, oldKey, oldPrefix, next))
    const kept = others.filter((o) => o.sealed)

    await writeDurable(f.tmp, main)
    for (const o of kept) await writeDurable(`${o.file}.tmp`, o.sealed)
    for (const o of kept) {
      await retry(() => fs.rename(`${o.file}.tmp`, o.file))
      replaced.push(o)
    }
    await retry(() => fs.rename(f.tmp, f.main))
  } catch (e) {
    next.key.fill(0)
    // best effort: what can not be put back stays sealed under a key nobody has any more
    for (const o of replaced) await writeDurable(o.file, o.buf).catch(() => {})
    for (const file of [f.tmp, ...others.map((o) => `${o.file}.tmp`)]) await remove(file).catch(() => {})
    throw e
  } finally {
    oldKey.fill(0)
  }
  // the change is done here, a broken backup that can not be removed opens nothing anyway
  for (const o of others) if (o.drop) await remove(o.file).catch(() => {})
  return next
}

// when vault.awa itself did not open, the copy that did becomes vault.awa again
// and the broken one is kept as vault.awa.damaged instead of being rotated away by the next saves.
// one case is not damage: a password change that was cut short right before its last rename leaves a
// whole vault.awa under the old password next to the finished tmp. that one is removed, not kept
async function repair(f, file, prefix) {
  const old = file === f.tmp ? await fs.readFile(f.main).catch(() => null) : null
  let stale = false
  try {
    stale = old !== null && !readLayout(old).prefix.equals(prefix)
  } catch {
    // not a vault file at all, kept as damaged
  }
  if (stale) await remove(f.main)
  else await retry(() => fs.rename(f.main, f.damaged)).catch(ignoreMissing)
  if (file === f.tmp) await retry(() => fs.rename(f.tmp, f.main))
  else await retry(() => fs.copyFile(file, f.main))
}

// tries vault.awa, then a finished tmp, then bak1..bak5, and returns the first one that opens.
// the kdf runs once per distinct header, so a wrong password costs one derive, not seven
export async function open(dir, password) {
  await crypto.ready
  const f = files(dir)
  const keys = new Map()
  const refused = new Set()
  const seen = { file: false, unreadable: false, wrongPassword: false, unwrapped: false }
  try {
    for (const file of [f.main, f.tmp, ...f.baks]) {
      const opened = await tryCandidate(file, password, keys, refused, seen)
      if (!opened) continue
      // a file that could not even be read (held by another program) may be fine, so nothing is moved then
      if (file !== f.main && !seen.unreadable) await repair(f, file, opened.prefix)
      return { ...opened, source: path.basename(file) }
    }
  } finally {
    for (const k of keys.values()) k.fill(0)
  }
  // a password that opened any wrapped key is right, so a failure after that is damage
  throw new VaultError(!seen.file ? 'missing' : seen.wrongPassword && !seen.unwrapped ? 'wrong-password' : 'corrupt')
}

// returns { key, prefix, data } or null. anything wrong with this one file just moves on to the next
async function tryCandidate(file, password, keys, refused, seen) {
  let buf
  try {
    buf = await retry(() => fs.readFile(file))
  } catch (e) {
    if (e.code !== 'ENOENT') seen.file = seen.unreadable = true
    return null
  }
  seen.file = true
  let v
  try {
    v = readLayout(buf)
  } catch {
    return null
  }
  const id = v.header.toString('hex')
  const wrapId = id + v.wrapped.toString('hex')
  if (refused.has(wrapId)) return null
  if (!keys.has(id)) {
    if (keys.size >= MAX_DERIVES) return null
    try {
      keys.set(id, crypto.deriveKey(password, v.salt, v.kdf))
    } catch {
      return null
    }
  }
  let key
  try {
    key = crypto.open(keys.get(id), v.wrapped, v.header)
  } catch {
    refused.add(wrapId)
    seen.wrongPassword = true
    return null
  }
  seen.unwrapped = true
  let plain
  try {
    plain = crypto.open(key, v.body, DATA_AAD)
    return { key, prefix: Buffer.from(v.prefix), data: unpad(plain) }
  } catch {
    key.fill(0)
    return null
  } finally {
    plain?.fill(0)
  }
}
