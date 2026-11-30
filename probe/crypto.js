// throwaway probe: what does electron 44's node crypto (BoringSSL) give us?
// run: npx electron probe/crypto.js  (with ELECTRON_RUN_AS_NODE unset)
import { app } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const out = { ranAsElectron: Boolean(process.versions.electron && process.type === 'browser') };

function attempt(name, fn) {
  try {
    out[name] = { ok: true, value: fn() };
  } catch (err) {
    out[name] = { ok: false, error: `${err.code ?? ''} ${err.message}`.trim() };
  }
}

out.versions = {
  electron: process.versions.electron,
  node: process.versions.node,
  v8: process.versions.v8,
  openssl: process.versions.openssl,
  boringssl: process.versions.boringssl,
};

// argon2id
out.argon2 = { typeofArgon2: typeof crypto.argon2, typeofArgon2Sync: typeof crypto.argon2Sync };

// RFC 9106 section 5.3 argon2id test vector
const rfcParams = {
  message: Buffer.alloc(32, 0x01),
  nonce: Buffer.alloc(16, 0x02),
  secret: Buffer.alloc(8, 0x03),
  associatedData: Buffer.alloc(12, 0x04),
  parallelism: 4,
  tagLength: 32,
  memory: 32,
  passes: 3,
};
const rfcExpected = '0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659';

attempt('argon2idTestVector', () => {
  const tag = crypto.argon2Sync('argon2id', rfcParams).toString('hex');
  return { tag, expected: rfcExpected, match: tag === rfcExpected };
});

// the planned defaults: 64 MiB, 3 passes, 1 lane. how long does it take here?
attempt('argon2idPlannedTiming', () => {
  const t0 = performance.now();
  crypto.argon2Sync('argon2id', {
    message: Buffer.from('correct horse battery staple'),
    nonce: crypto.randomBytes(16),
    parallelism: 1,
    tagLength: 32,
    memory: 64 * 1024,
    passes: 3,
  });
  return { ms: Math.round(performance.now() - t0) };
});

// scrypt, only for the record as a built-in fallback kdf
attempt('scryptAvailable', () => crypto.scryptSync('pw', 'saltsaltsaltsalt', 32, { N: 2 ** 14 }).length === 32);

// aead
const ciphers = crypto.getCiphers();
out.ciphers = {
  'chacha20-poly1305': ciphers.includes('chacha20-poly1305'),
  'aes-256-gcm': ciphers.includes('aes-256-gcm'),
};

function seal(alg, key, nonce, aad, plain) {
  const c = crypto.createCipheriv(alg, key, nonce, { authTagLength: 16 });
  c.setAAD(aad, { plaintextLength: plain.length });
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return { ct, tag: c.getAuthTag() };
}

function open(alg, key, nonce, aad, ct, tag) {
  const d = crypto.createDecipheriv(alg, key, nonce, { authTagLength: 16 });
  d.setAAD(aad, { plaintextLength: ct.length });
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
}

function mustFail(fn) {
  try {
    fn();
    return 'NOT REJECTED';
  } catch (err) {
    return `rejected: ${err.message}`;
  }
}

for (const alg of ['chacha20-poly1305', 'aes-256-gcm']) {
  attempt(`aead:${alg}`, () => {
    const key = crypto.randomBytes(32);
    const nonce = crypto.randomBytes(12);
    const aad = Buffer.from('AWA1 header');
    const plain = Buffer.from('a secret note, with ünïcödé');
    const { ct, tag } = seal(alg, key, nonce, aad, plain);
    const back = open(alg, key, nonce, aad, ct, tag);

    const flippedCt = Buffer.from(ct);
    flippedCt[0] ^= 1;
    const flippedTag = Buffer.from(tag);
    flippedTag[0] ^= 1;

    return {
      roundTrip: back.equals(plain),
      tamperedCiphertext: mustFail(() => open(alg, key, nonce, aad, flippedCt, tag)),
      tamperedTag: mustFail(() => open(alg, key, nonce, aad, ct, flippedTag)),
      wrongAad: mustFail(() => open(alg, key, nonce, Buffer.from('AWA2 header'), ct, tag)),
      wrongKey: mustFail(() => open(alg, crypto.randomBytes(32), nonce, aad, ct, tag)),
    };
  });
}

const json = JSON.stringify(out, null, 2);
console.log(json);
const dir = path.join(import.meta.dirname, 'out');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'crypto.json'), json);

if (process.versions.electron && app) app.quit();
