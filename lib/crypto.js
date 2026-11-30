// the only module that touches crypto. argon2id comes from libsodium because electron's BoringSSL build
// throws ERR_CRYPTO_ARGON2_NOT_SUPPORTED, the aead is node's own aes-256-gcm
import crypto from 'node:crypto'
import sodium from 'libsodium-wrappers-sumo'

export const KEY_BYTES = 32
export const SALT_BYTES = 16
export const NONCE_BYTES = 12
export const TAG_BYTES = 16
export const KDF_ARGON2ID = 2

// about 450 ms on this pc in electron 44. libsodium's argon2id always runs with 1 lane
export const KDF_DEFAULTS = Object.freeze({ alg: KDF_ARGON2ID, memKiB: 128 * 1024, passes: 3, lanes: 1 })

// a vault file names its own kdf cost, so the bounds stop a crafted file from asking for gigabytes
// or freezing main for long. the top is 4x the default memory
const MEM_KIB = [8 * 1024, 512 * 1024]
const PASSES = [1, 8]

export const ready = sodium.ready

export const randomBytes = (n) => crypto.randomBytes(n)

export function checkKdf({ alg, memKiB, passes, lanes }) {
  const within = (v, [lo, hi]) => Number.isInteger(v) && v >= lo && v <= hi
  if (alg !== KDF_ARGON2ID || lanes !== 1 || !within(memKiB, MEM_KIB) || !within(passes, PASSES)) {
    throw new Error('unsupported kdf parameters')
  }
}

// password is a string from the unlock screen. the Buffer copy made here is zeroed before returning,
// the js string and libsodium's wasm heap copy can not be wiped
export function deriveKey(password, salt, kdf) {
  checkKdf(kdf)
  if (salt.length !== SALT_BYTES) throw new Error('bad salt')
  const pw = Buffer.from(password.normalize('NFC'), 'utf8')
  try {
    const out = sodium.crypto_pwhash(KEY_BYTES, pw, salt, kdf.passes, kdf.memKiB * 1024, sodium.crypto_pwhash_ALG_ARGON2ID13)
    return Buffer.from(out.buffer, out.byteOffset, out.byteLength)
  } finally {
    pw.fill(0)
  }
}

// sealed layout: nonce (12) | ciphertext | tag (16)
export function seal(key, plaintext, aad) {
  const nonce = randomBytes(NONCE_BYTES)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES })
  cipher.setAAD(aad)
  return Buffer.concat([nonce, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()])
}

// throws on a wrong key, a changed byte or different aad
export function open(key, sealed, aad) {
  if (sealed.length < NONCE_BYTES + TAG_BYTES) throw new Error('sealed data too short')
  const nonce = sealed.subarray(0, NONCE_BYTES)
  const tag = sealed.subarray(sealed.length - TAG_BYTES)
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES })
  decipher.setAAD(aad)
  decipher.setAuthTag(tag)
  // the plaintext parts are zeroed once joined, the result is the only copy left
  const parts = [decipher.update(sealed.subarray(NONCE_BYTES, sealed.length - TAG_BYTES))]
  try {
    parts.push(decipher.final())
    return Buffer.concat(parts)
  } finally {
    for (const p of parts) p.fill(0)
  }
}
