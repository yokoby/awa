// the only place the master key and the decrypted notes live. nothing here is ever sent to the renderer
// except note content while unlocked
import * as crypto from './crypto.js'
import * as vault from './vault.js'

// renderer/app.js checks the same minimum for a quick message, this is the check that counts
export const MIN_PASSWORD = 8
const MAX_PASSWORD = 1024
// with a 1 s autosave, rotating on every save would leave 5 backups that cover a few seconds
const BACKUP_EVERY_MS = 10 * 60 * 1000
export const AUTOSAVE_MS = 1000
// steady typing keeps pushing the autosave back, this is the longest a change waits
export const AUTOSAVE_MAX_MS = 5000
const RETRY_MS = 3000
// renderer/index.html has the same numbers as maxlength, these are the checks that count
export const LIMITS = Object.freeze({ title: 200, body: 1_000_000, tags: 32, tag: 40 })

let dir = null
let onSaveError = () => {}
let state = null // { key, prefix } while unlocked
let data = null
let saving = Promise.resolve()
let autosave = null
let pendingSince = 0 // when the oldest change still waiting for its autosave was made
let unsaved = false // the last autosave failed
let lastBackup = 0
let opening = false
// counts lock() calls, so an unlock that was still running when a lock came in can tell and give up
let locks = 0

export function init(vaultDir, hooks = {}) {
  dir = vaultDir
  if (hooks.onSaveError) onSaveError = hooks.onSaveError
}

export async function status() {
  if (state) return 'unlocked'
  return (await vault.hasVault(dir)) ? 'locked' : 'none'
}

export const isUnlocked = () => state !== null

// a lock that came in while the kdf ran wins: the key that just opened is dropped
function stillWanted(since, key) {
  if (locks === since) return
  key.fill(0)
  throw new vault.VaultError('locked')
}

// create and unlock both replace the whole session, so only one may run at a time
async function exclusive(fn) {
  if (opening) throw new vault.VaultError('busy')
  opening = true
  try {
    await flush()
    return await fn()
  } finally {
    opening = false
  }
}

function checkNewPassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) throw new vault.VaultError('weak-password')
  if (password.length > MAX_PASSWORD) throw new vault.VaultError('long-password')
}

// both take note of the lock count when called, before anything is awaited
export function create(password) {
  const since = locks
  return exclusive(async () => {
    checkNewPassword(password)
    const empty = { notes: [] }
    const created = await vault.create(dir, password, empty)
    stillWanted(since, created.key)
    lock()
    state = created
    data = empty
    lastBackup = Date.now()
  })
}

// resolves to the file it opened. throws VaultError wrong-password, corrupt, missing or busy
export function unlock(password) {
  const since = locks
  return exclusive(async () => {
    if (typeof password !== 'string' || !password || password.length > MAX_PASSWORD) {
      throw new vault.VaultError('wrong-password')
    }
    const opened = await vault.open(dir, password)
    stillWanted(since, opened.key)
    // only when already unlocked: a change that came in during the open is saved before its key goes
    await flush()
    stillWanted(since, opened.key)
    lock()
    state = { key: opened.key, prefix: opened.prefix }
    data = opened.data
    lastBackup = 0
    return opened.source
  })
}

// runs in the save queue, so no save writes with the old key while the files are sealed again.
// a lock flushes first and so waits for the change. should one get in anyway, the new key is dropped
// and the vault opens with the new password
export function changePassword(oldPassword, newPassword) {
  const since = locks
  return exclusive(async () => {
    if (!state || locks !== since) throw new vault.VaultError('locked')
    if (typeof oldPassword !== 'string' || !oldPassword || oldPassword.length > MAX_PASSWORD) {
      throw new vault.VaultError('wrong-password')
    }
    checkNewPassword(newPassword)
    const run = saving.then(async () => {
      if (!state || locks !== since) throw new vault.VaultError('locked')
      const next = await vault.changePassword(dir, state, data, oldPassword, newPassword)
      stillWanted(since, next.key)
      state.key.fill(0)
      state = next
    })
    saving = run.catch(() => {})
    return run
  })
}

// saves run one after another, each one writes the data as it is when it starts.
// a save still queued when lock() runs does nothing, so callers flush() before locking
export function save() {
  const run = saving.then(() => {
    if (!state) return
    const rotate = Date.now() - lastBackup >= BACKUP_EVERY_MS
    return vault.save(dir, state, data, { rotate }).then(() => {
      if (rotate) lastBackup = Date.now()
    })
  })
  saving = run.catch(() => {})
  return run
}

// runs an autosave that is still waiting, or one that failed, right away.
// resolves once every save is done, to false when the notes in memory are not on disk
export function flush() {
  if (autosave || unsaved) autosaveNow()
  return saving.then(() => !unsaved)
}

// every save writes all the notes, so one that lands covers every earlier one that failed.
// a failed one is tried again on a timer, and reported once until a save lands
function autosaveNow() {
  clearTimeout(autosave)
  autosave = null
  pendingSince = 0
  const failedBefore = unsaved
  unsaved = false
  save().catch((e) => {
    if (!state) return
    unsaved = true
    autosave ??= setTimeout(autosaveNow, RETRY_MS)
    if (!failedBefore) onSaveError(e)
  })
}

function queueSave() {
  const now = Date.now()
  pendingSince ||= now
  clearTimeout(autosave)
  autosave = setTimeout(autosaveNow, Math.max(0, Math.min(AUTOSAVE_MS, pendingSince + AUTOSAVE_MAX_MS - now)))
}

// strings in the dropped notes stay in the v8 heap until gc, only the key Buffer can really be zeroed.
// an autosave still waiting is dropped too, so callers flush() first
export function lock() {
  locks += 1
  clearTimeout(autosave)
  autosave = null
  pendingSince = 0
  unsaved = false
  state?.key.fill(0)
  state = null
  data = null
}

// notes. every call needs an unlocked session and hands out copies, never the objects held here

function unlocked() {
  if (!state) throw new vault.VaultError('locked')
  return data.notes
}

const copy = (note) => ({ ...note, tags: [...note.tags] })

function find(id) {
  const note = unlocked().find((n) => n.id === id)
  if (!note) throw new vault.VaultError('no-note')
  return note
}

// trims, folds whitespace and drops empty or repeated tags (case insensitive), keeps the first spelling
function cleanTags(tags) {
  if (!Array.isArray(tags) || tags.length > LIMITS.tags) throw new vault.VaultError('invalid')
  const seen = new Set()
  const out = []
  for (const t of tags) {
    if (typeof t !== 'string') throw new vault.VaultError('invalid')
    const tag = t.trim().replace(/\s+/g, ' ')
    if (tag.length > LIMITS.tag) throw new vault.VaultError('invalid')
    if (!tag || seen.has(tag.toLowerCase())) continue
    seen.add(tag.toLowerCase())
    out.push(tag)
  }
  return out
}

// only these fields can change. anything else in the patch is refused as a whole
function cleanPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new vault.VaultError('invalid')
  const out = {}
  for (const [k, v] of Object.entries(patch)) {
    if ((k === 'title' || k === 'body') && typeof v === 'string' && v.length <= LIMITS[k]) out[k] = v
    else if (k === 'tags') out.tags = cleanTags(v)
    else if (k === 'pinned' && typeof v === 'boolean') out.pinned = v
    else throw new vault.VaultError('invalid')
  }
  return out
}

export const listNotes = () => unlocked().map(copy)

export function addNote() {
  const notes = unlocked()
  const now = Date.now()
  const note = { id: crypto.randomBytes(12).toString('hex'), title: '', body: '', tags: [], pinned: false, created: now, updated: now }
  notes.push(note)
  queueSave()
  return copy(note)
}

// pinning is not an edit, so it leaves updated alone
export function updateNote(id, patch) {
  const note = find(id)
  const clean = cleanPatch(patch)
  const edited = ['title', 'body', 'tags'].some((k) => k in clean)
  Object.assign(note, clean)
  if (edited) note.updated = Date.now()
  queueSave()
  return copy(note)
}

// a note counts as already there when title, body and created time all match, so the same file twice adds nothing
const sameKey = (n) => `${n.created}\0${n.title}\0${n.body}`

// checked like a patch: one bad note refuses the whole list, and nothing is added
function cleanImported(n) {
  const ok =
    n && typeof n === 'object' &&
    typeof n.title === 'string' && n.title.length <= LIMITS.title &&
    typeof n.body === 'string' && n.body.length <= LIMITS.body &&
    typeof n.pinned === 'boolean' && Number.isFinite(n.created) && Number.isFinite(n.updated)
  if (!ok) throw new vault.VaultError('invalid')
  return { title: n.title, body: n.body, tags: cleanTags(n.tags), pinned: n.pinned, created: n.created, updated: n.updated }
}

// adds notes from another app with one save. the changes waiting before it are saved first, then the import's
// save always rotates a backup, so vault.awa.bak1 is the vault from right before the import.
// resolves to { added, duplicates }. a failed save is retried and reported like any autosave
export async function importNotes(list) {
  const since = locks
  unlocked()
  if (!Array.isArray(list)) throw new vault.VaultError('invalid')
  const clean = list.map(cleanImported)
  await flush()
  if (locks !== since) throw new vault.VaultError('locked')
  const seen = new Set(data.notes.map(sameKey))
  let duplicates = 0
  for (const n of clean) {
    const key = sameKey(n)
    if (seen.has(key)) {
      duplicates += 1
      continue
    }
    seen.add(key)
    data.notes.push({ id: crypto.randomBytes(12).toString('hex'), ...n })
  }
  const added = clean.length - duplicates
  if (added) {
    lastBackup = 0
    queueSave()
    await flush()
  }
  return { added, duplicates }
}

export function deleteNote(id) {
  const note = find(id)
  data.notes.splice(data.notes.indexOf(note), 1)
  queueSave()
}
