import { test } from 'node:test'
import assert from 'node:assert/strict'
import nodeCrypto from 'node:crypto'
import * as c from '../lib/crypto.js'

// small kdf cost so the suite stays fast, the default cost is checked once below
const FAST = { ...c.KDF_DEFAULTS, memKiB: 8 * 1024, passes: 1 }
const salt = Buffer.alloc(c.SALT_BYTES, 7)
const aad = Buffer.from('header')

await c.ready

test('argon2id from libsodium matches node argon2id where node has it', (t) => {
  let ref
  try {
    ref = nodeCrypto.argon2Sync('argon2id', { message: Buffer.from('pässword'), nonce: salt, parallelism: 1, tagLength: 32, memory: 8 * 1024, passes: 1 })
  } catch {
    return t.skip('this runtime has no argon2 (electron BoringSSL)')
  }
  assert.ok(c.deriveKey('pässword', salt, FAST).equals(ref))
})

test('deriveKey depends on password and salt and normalizes unicode', () => {
  const k = c.deriveKey('password one', salt, FAST)
  assert.equal(k.length, c.KEY_BYTES)
  assert.ok(k.equals(c.deriveKey('password one', salt, FAST)))
  assert.ok(!k.equals(c.deriveKey('password two', salt, FAST)))
  assert.ok(!k.equals(c.deriveKey('password one', Buffer.alloc(c.SALT_BYTES, 8), FAST)))
  assert.ok(c.deriveKey('café', salt, FAST).equals(c.deriveKey('café', salt, FAST)))
})

test('deriveKey runs with the default cost', () => {
  assert.equal(c.deriveKey('password', salt, c.KDF_DEFAULTS).length, c.KEY_BYTES)
})

test('checkKdf refuses costs outside the bounds', () => {
  for (const bad of [
    { ...FAST, memKiB: 4 * 1024 * 1024 },
    { ...FAST, memKiB: 1024 },
    { ...FAST, passes: 0 },
    { ...FAST, passes: 11 },
    { ...FAST, lanes: 4 },
    { ...FAST, alg: 1 },
  ]) {
    assert.throws(() => c.checkKdf(bad), /unsupported kdf/)
  }
})

test('seal and open round trip with a fresh nonce each time', () => {
  const key = c.randomBytes(c.KEY_BYTES)
  const a = c.seal(key, Buffer.from('secret note'), aad)
  const b = c.seal(key, Buffer.from('secret note'), aad)
  assert.equal(a.length, c.NONCE_BYTES + 11 + c.TAG_BYTES)
  assert.ok(!a.subarray(0, c.NONCE_BYTES).equals(b.subarray(0, c.NONCE_BYTES)))
  assert.equal(c.open(key, a, aad).toString(), 'secret note')
})

test('open refuses a changed byte anywhere, a wrong key or wrong aad', () => {
  const key = c.randomBytes(c.KEY_BYTES)
  const sealed = c.seal(key, Buffer.from('secret note'), aad)
  for (let i = 0; i < sealed.length; i++) {
    const bad = Buffer.from(sealed)
    bad[i] ^= 1
    assert.throws(() => c.open(key, bad, aad), `byte ${i}`)
  }
  assert.throws(() => c.open(c.randomBytes(c.KEY_BYTES), sealed, aad))
  assert.throws(() => c.open(key, sealed, Buffer.from('other')))
  assert.throws(() => c.open(key, sealed.subarray(0, 20), aad))
})
