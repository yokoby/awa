import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as session from '../lib/session.js'
import * as vault from '../lib/vault.js'

// session uses the real default kdf cost, so these tests share one vault
const PW = 'session test password'
let dir
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'awa-session-'))
  session.init(dir)
})
after(() => fs.rmSync(dir, { recursive: true, force: true }))

const code = (p) => p.then(() => null, (e) => e.code)

test('create checks the password and refuses a second run at the same time', async () => {
  assert.equal(await session.status(), 'none')
  assert.equal(await code(session.create('short')), 'weak-password')
  assert.equal(await code(session.create('x'.repeat(2000))), 'long-password')
  const results = await Promise.all([code(session.create(PW)), code(session.create(PW))])
  assert.deepEqual(results.sort(), ['busy', null].sort())
  assert.equal(await session.status(), 'unlocked')
  assert.equal(await code(session.create(PW)), 'exists')
})

test('lock forgets the key, unlock needs the right password', async () => {
  session.lock()
  assert.equal(await session.status(), 'locked')
  assert.equal(await code(session.unlock('not it at all')), 'wrong-password')
  assert.equal(await code(session.unlock(42)), 'wrong-password')
  assert.equal(await session.unlock(PW), vault.FILE)
  assert.equal(await session.status(), 'unlocked')
})

test('a lock that comes in while an unlock is still running wins', async () => {
  session.lock()
  const right = session.unlock(PW)
  session.lock()
  assert.equal(await code(right), 'locked')
  assert.equal(session.isUnlocked(), false)
  // the next unlock is not affected
  await session.unlock(PW)
  assert.equal(session.isUnlocked(), true)
})

test('saves run in order, the first one after unlock rotates a backup, a save queued after lock does nothing', async () => {
  const f = vault.files(dir)
  await Promise.all([session.save(), session.save(), session.save()])
  assert.ok(fs.existsSync(f.bak(1)))
  assert.ok(!fs.existsSync(f.bak(2)), 'only the first save in 10 minutes rotates')
  const before = fs.readFileSync(f.main)
  const queued = session.save()
  session.lock()
  await queued
  await session.flush()
  assert.ok(fs.readFileSync(f.main).equals(before), 'nothing was written after lock')
})

const sync = (fn) => {
  try {
    fn()
    return null
  } catch (e) {
    return e.code
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test('note calls need an unlocked session', () => {
  assert.equal(sync(() => session.listNotes()), 'locked')
  assert.equal(sync(() => session.addNote()), 'locked')
  assert.equal(sync(() => session.updateNote('x', { title: 'a' })), 'locked')
  assert.equal(sync(() => session.deleteNote('x')), 'locked')
})

test('notes can be added, edited, pinned, tagged and deleted, and copies never leak the held objects', async () => {
  await session.unlock(PW)
  assert.deepEqual(session.listNotes(), [])
  const a = session.addNote()
  assert.match(a.id, /^[0-9a-f]{24}$/)
  assert.deepEqual({ ...a, id: 0, created: 0, updated: 0 }, { id: 0, title: '', body: '', tags: [], pinned: false, created: 0, updated: 0 })

  await sleep(5)
  const edited = session.updateNote(a.id, { title: 'groceries', body: 'eggs\nmilk', tags: ['  Home ', 'home', 'to  do', ''] })
  assert.equal(edited.title, 'groceries')
  assert.deepEqual(edited.tags, ['Home', 'to do'])
  assert.ok(edited.updated > a.updated)

  const pinned = session.updateNote(a.id, { pinned: true })
  assert.equal(pinned.pinned, true)
  assert.equal(pinned.updated, edited.updated, 'pinning is not an edit')

  pinned.tags.push('changed outside')
  session.listNotes()[0].title = 'changed outside'
  assert.deepEqual(session.listNotes()[0].tags, ['Home', 'to do'])
  assert.equal(session.listNotes()[0].title, 'groceries')

  const b = session.addNote()
  session.deleteNote(b.id)
  assert.deepEqual(session.listNotes().map((n) => n.id), [a.id])
  assert.equal(sync(() => session.deleteNote(b.id)), 'no-note')
  assert.equal(sync(() => session.updateNote(b.id, { title: 'x' })), 'no-note')
})

test('a bad patch is refused as a whole and changes nothing', () => {
  const [note] = session.listNotes()
  const bad = [
    null, [], 'title', { id: 'other' }, { created: 1 }, { title: 1 }, { body: null }, { pinned: 'yes' },
    { title: 'x'.repeat(session.LIMITS.title + 1) }, { body: 'x'.repeat(session.LIMITS.body + 1) },
    { tags: 'home' }, { tags: [1] }, { tags: ['x'.repeat(session.LIMITS.tag + 1)] },
    { tags: Array.from({ length: session.LIMITS.tags + 1 }, (_, i) => `t${i}`) },
    { title: 'ok', pinned: 'no' },
  ]
  for (const patch of bad) assert.equal(sync(() => session.updateNote(note.id, patch)), 'invalid', JSON.stringify(patch)?.slice(0, 60))
  assert.deepEqual(session.listNotes(), [note])
})

test('autosave waits for a quiet second, flush saves at once, and everything is back after lock and unlock', async () => {
  const f = vault.files(dir)
  await session.flush()
  const start = fs.readFileSync(f.main)

  session.updateNote(session.listNotes()[0].id, { body: 'eggs\nmilk\nbread' })
  await sleep(session.AUTOSAVE_MS / 2)
  session.updateNote(session.listNotes()[0].id, { body: 'eggs\nmilk\nbread\nbutter' })
  await sleep(session.AUTOSAVE_MS / 2 + 100)
  assert.ok(fs.readFileSync(f.main).equals(start), 'the second edit pushed the save back')
  await sleep(session.AUTOSAVE_MS)
  const saved = fs.readFileSync(f.main)
  assert.ok(!saved.equals(start), 'autosave ran on its own')
  assert.equal(await session.flush(), true)

  session.addNote()
  await session.flush()
  assert.ok(!fs.readFileSync(f.main).equals(saved), 'flush ran the waiting autosave')
  const held = session.listNotes()

  session.lock()
  await session.unlock(PW)
  assert.deepEqual(session.listNotes(), held)
  assert.equal(held[0].body, 'eggs\nmilk\nbread\nbutter')
  assert.ok(!fs.readFileSync(f.main).includes('butter'), 'the vault holds no plaintext')
})

test('a failed autosave is reported and tried again by the next flush', async () => {
  const f = vault.files(dir)
  const errors = []
  session.init(dir, { onSaveError: (e) => errors.push(e.code) })
  await session.flush()
  const before = fs.readFileSync(f.main)
  fs.mkdirSync(f.tmp)
  try {
    session.updateNote(session.listNotes()[0].id, { title: 'saved later' })
    assert.equal(await session.flush(), false, 'flush says the notes are not on disk')
    assert.equal(await session.flush(), false)
    assert.equal(errors.length, 1, 'reported once, not on every try')
    assert.ok(fs.readFileSync(f.main).equals(before))
  } finally {
    fs.rmdirSync(f.tmp)
  }
  assert.equal(await session.flush(), true)
  assert.ok(!fs.readFileSync(f.main).equals(before), 'flush saved what the failed autosave could not')
  assert.equal(errors.length, 1)
  await session.flush()
  assert.equal(errors.length, 1, 'nothing left to save')
})

test('steady typing does not push the autosave back for ever', async () => {
  const f = vault.files(dir)
  await session.flush()
  const before = fs.readFileSync(f.main)
  const { id } = session.listNotes()[0]
  const gap = session.AUTOSAVE_MS * 0.6
  for (let t = 0; t < session.AUTOSAVE_MAX_MS; t += gap) {
    session.updateNote(id, { body: `typing ${t}` })
    await sleep(gap)
  }
  // the last edit is younger than AUTOSAVE_MS here, so only the max wait can have saved
  assert.ok(!fs.readFileSync(f.main).equals(before))
  session.lock()
})

const imported = (title, extra = {}) => ({ title, body: `${title} body`, tags: ['moved'], pinned: false, created: 1000, updated: 2000, ...extra })

test('import needs an unlocked session and refuses a bad list as a whole', async () => {
  assert.equal(await code(session.importNotes([imported('a')])), 'locked')
  await session.unlock(PW)
  const before = session.listNotes()
  const bad = [
    null, 'a', [null], [{ ...imported('a'), title: 1 }], [{ ...imported('a'), pinned: 'yes' }], [{ ...imported('a'), created: NaN }],
    [imported('ok'), imported('x'.repeat(session.LIMITS.title + 1))],
    [imported('a', { body: 'x'.repeat(session.LIMITS.body + 1) })],
    [imported('a', { tags: ['x'.repeat(session.LIMITS.tag + 1)] })],
  ]
  for (const list of bad) assert.equal(await code(session.importNotes(list)), 'invalid', JSON.stringify(list)?.slice(0, 60))
  assert.deepEqual(session.listNotes(), before)
})

test('import adds the notes with one save, rotates a backup first, and the same notes twice add nothing', async () => {
  const f = vault.files(dir)
  const held = session.listNotes()
  session.updateNote(held[0].id, { title: 'edited right before the import' })
  const result = await session.importNotes([imported('a', { pinned: true, tags: [' Moved ', 'moved'] }), imported('b'), imported('b')])
  assert.deepEqual(result, { added: 2, duplicates: 1 })

  const notes = session.listNotes()
  const added = notes.slice(held.length)
  assert.deepEqual(added.map((n) => ({ ...n, id: 0 })), [
    { id: 0, title: 'a', body: 'a body', tags: ['Moved'], pinned: true, created: 1000, updated: 2000 },
    { id: 0, title: 'b', body: 'b body', tags: ['moved'], pinned: false, created: 1000, updated: 2000 },
  ])
  for (const n of added) assert.match(n.id, /^[0-9a-f]{24}$/)
  assert.notEqual(added[0].id, added[1].id)

  // bak1 holds the vault from right before the import, the edit made just before it included
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'awa-session-bak-'))
  try {
    fs.copyFileSync(f.bak(1), path.join(fresh, vault.FILE))
    const { data, key } = await vault.open(fresh, PW)
    key.fill(0)
    assert.equal(data.notes.length, held.length)
    assert.equal(data.notes[0].title, 'edited right before the import')
  } finally {
    fs.rmSync(fresh, { recursive: true, force: true })
  }

  assert.deepEqual(await session.importNotes([imported('a'), imported('b')]), { added: 0, duplicates: 2 })
  assert.equal(session.listNotes().length, notes.length)

  session.lock()
  await session.unlock(PW)
  assert.deepEqual(session.listNotes(), notes, 'the import was saved')
  // a lock while the import waits for its first flush wins, nothing is added
  const late = session.importNotes([imported('late')])
  session.lock()
  assert.equal(await code(late), 'locked')
  await session.unlock(PW)
  assert.deepEqual(session.listNotes(), notes)
  session.lock()
})

// last on purpose: the shared vault has a new password afterwards
test('change password checks both passwords, keeps the notes, and the old one opens nothing afterwards', async () => {
  const NEW = 'session new password'
  assert.equal(await code(session.changePassword(PW, NEW)), 'locked')
  await session.unlock(PW)
  const notes = session.listNotes()
  assert.equal(await code(session.changePassword('not it at all', NEW)), 'wrong-password')
  assert.equal(await code(session.changePassword(PW, 'short')), 'weak-password')
  assert.equal(await code(session.changePassword('', NEW)), 'wrong-password')
  // an edit queued before the change is saved with the old key first, one after it with the new key
  session.updateNote(notes[0].id, { title: 'before the change' })
  await session.changePassword(PW, NEW)
  session.updateNote(notes[0].id, { title: 'after the change' })
  assert.equal(await session.flush(), true)
  session.lock()
  assert.equal(await code(session.unlock(PW)), 'wrong-password')
  await session.unlock(NEW)
  assert.equal(session.listNotes()[0].title, 'after the change')
  assert.equal(session.listNotes().length, notes.length)
  session.lock()
})
