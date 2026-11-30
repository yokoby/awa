const $ = (id) => document.getElementById(id)

const TABS = ['notes', 'settings']

function showTab(name, animate = true) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name))
  const at = TABS.indexOf(name)
  TABS.forEach((n, i) => {
    const v = $(`view-${n}`)
    if (!animate) v.style.transition = 'none'
    v.style.transform = `translateX(${(i - at) * 100}%)`
    v.style.opacity = i === at ? '1' : '0'
    v.style.pointerEvents = i === at ? 'auto' : 'none'
    if (!animate) {
      void v.offsetWidth
      v.style.transition = ''
    }
  })
}
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => showTab(t.dataset.tab)))
$('btn-lock').addEventListener('click', () => api.lock())
$('btn-min').addEventListener('click', () => api.minimize())
$('btn-max').addEventListener('click', () => api.maximize())
$('btn-close').addEventListener('click', () => api.close())

// toasts and the confirm modal. text always goes in through textContent, the csp refuses html strings
const SVG = 'http://www.w3.org/2000/svg'
const RING = 2 * Math.PI * 6
const TOAST_MS = 3500

function toast(message, kind = 'info', ms = TOAST_MS) {
  const el = document.createElement('div')
  el.className = `toast toast-${kind}`
  const text = document.createElement('div')
  text.className = 'toast-message'
  text.textContent = message
  const close = document.createElement('span')
  close.className = 'toast-close'
  close.textContent = '[x]'
  const ring = document.createElementNS(SVG, 'svg')
  ring.setAttribute('class', 'toast-ring')
  ring.setAttribute('viewBox', '0 0 14 14')
  const circle = (cls) => {
    const c = document.createElementNS(SVG, 'circle')
    for (const [k, v] of Object.entries({ class: cls, cx: 7, cy: 7, r: 6 })) c.setAttribute(k, v)
    ring.append(c)
    return c
  }
  circle('toast-ring-bg')
  const fg = circle('toast-ring-fg')
  fg.style.strokeDasharray = RING
  fg.style.transitionDuration = `${ms}ms`
  el.append(text, close, ring)
  $('toast-container').append(el)
  // two frames, so the start state is painted before the transition runs
  requestAnimationFrame(() => requestAnimationFrame(() => {
    el.classList.add('show')
    fg.style.strokeDashoffset = RING
  }))
  const remove = () => {
    el.classList.remove('show')
    setTimeout(() => el.remove(), 250)
  }
  const timer = setTimeout(remove, ms)
  close.addEventListener('click', () => {
    clearTimeout(timer)
    remove()
  })
}

// resolves true for yes, false for no, escape or a click outside the box
function confirmModal(text) {
  const overlay = $('modal-overlay')
  document.activeElement?.blur()
  $('modal-title').textContent = text
  overlay.classList.remove('hidden')
  return new Promise((resolve) => {
    const done = (answer) => {
      overlay.classList.add('hidden')
      $('modal-yes').removeEventListener('click', yes)
      $('modal-no').removeEventListener('click', no)
      overlay.removeEventListener('click', outside)
      document.removeEventListener('keydown', key, true)
      resolve(answer)
    }
    const yes = () => done(true)
    const no = () => done(false)
    const outside = (e) => e.target === overlay && no()
    // tab is swallowed too, so focus can not move to a field behind the overlay and enter stays a clear yes
    const key = (e) => {
      if (e.key !== 'Escape' && e.key !== 'Enter' && e.key !== 'Tab') return
      e.preventDefault()
      if (e.key === 'Tab') return
      e.stopPropagation()
      done(e.key === 'Enter')
    }
    $('modal-yes').addEventListener('click', yes)
    $('modal-no').addEventListener('click', no)
    overlay.addEventListener('click', outside)
    document.addEventListener('keydown', key, true)
  })
}

// notes. main holds the real copy and checks every change, this page keeps what it was handed while unlocked
const NOTE_ERRORS = {
  locked: 'awa is locked',
  'no-note': 'that note is gone',
  invalid: 'that change was refused',
  failed: 'something went wrong',
}
// same limit as lib/session.js, which is the check that counts
const MAX_TAGS = 32
// tag is the lower case tag the sidebar filters by, or null. words is the search, lower case.
// search only reads the notes this page already holds, nothing is indexed or kept
const notes = { all: [], openId: null, tag: null, words: [] }
let lastErrorToast = 0

// one error toast every few seconds at most, a failing edit would otherwise toast on every key
function noteError(result) {
  if (Date.now() - lastErrorToast < TOAST_MS) return
  lastErrorToast = Date.now()
  toast(NOTE_ERRORS[result?.error] ?? NOTE_ERRORS.failed, 'error')
}

const byId = (id) => notes.all.find((n) => n.id === id)
const newestFirst = (list) => [...list].sort((a, b) => b.updated - a.updated)
const label = (n) => n.title.trim() || n.body.trimStart().split('\n', 1)[0].slice(0, 80).trim() || 'untitled'
const tagKey = (t) => t.toLowerCase()
const hasTag = (n, key) => n.tags.some((t) => tagKey(t) === key)

// every word has to be somewhere in the title, the body or the tags
function matches(n) {
  if (!notes.words.length) return true
  // kept on the note until it changes, so a search key does not lower case every body again
  n.hay ??= `${n.title}\n${n.body}\n${n.tags.join('\n')}`.toLowerCase()
  return notes.words.every((w) => n.hay.includes(w))
}

// awa has no archive. notes with this tag stay out of the main list, picking any tag or searching finds them
const ARCHIVED = 'archived'
const isArchived = (n) => hasTag(n, ARCHIVED)
const inMainFlow = (n) => notes.tag || notes.words.length || !isArchived(n)

// what the sidebar lists, in its order: pinned first, newest first within each part
function listed() {
  const shown = newestFirst(notes.all.filter((n) => (!notes.tag || hasTag(n, notes.tag)) && matches(n) && inMainFlow(n)))
  return [...shown.filter((n) => n.pinned), ...shown.filter((n) => !n.pinned)]
}

function div(cls, text) {
  const el = document.createElement('div')
  el.className = cls
  el.textContent = text
  return el
}

const TIME = new Intl.DateTimeFormat([], { hour: '2-digit', minute: '2-digit' })
const DATE = new Intl.DateTimeFormat()

function when(ms) {
  const d = new Date(ms)
  return d.toDateString() === new Date().toDateString() ? TIME.format(d) : DATE.format(d)
}

function noteItem(n) {
  const el = document.createElement('div')
  el.className = 'note-item'
  el.classList.toggle('active', n.id === notes.openId)
  el.dataset.id = n.id
  const tags = n.tags.map((t) => `#${t}`).join(' ')
  el.append(div('note-item-title', label(n)), div('note-item-meta', tags ? `${when(n.updated)}  ${tags}` : when(n.updated)))
  return el
}

// every tag in use with how many notes carry it, folded by case, sorted by name
function tagCounts() {
  const tags = new Map()
  for (const n of notes.all) {
    for (const t of n.tags) {
      const entry = tags.get(tagKey(t)) ?? { name: t, count: 0 }
      entry.count += 1
      tags.set(tagKey(t), entry)
    }
  }
  return [...tags].sort(([a], [b]) => a.localeCompare(b))
}

function renderTags() {
  const tags = tagCounts()
  // the filter goes away with the last note that had the tag
  if (notes.tag && !tags.some(([key]) => key === notes.tag)) notes.tag = null
  $('tag-section').classList.toggle('hidden', !tags.length)
  $('tag-list').replaceChildren(
    ...tags.map(([key, { name, count }]) => {
      const el = document.createElement('span')
      el.className = 'tag-item'
      el.classList.toggle('active', key === notes.tag)
      el.dataset.tag = key
      el.textContent = name
      const n = document.createElement('span')
      n.className = 'tag-count'
      n.textContent = count
      el.append(n)
      return el
    }),
  )
}

function renderList() {
  renderTags()
  const shown = listed()
  const pinned = shown.filter((n) => n.pinned)
  const rest = shown.filter((n) => !n.pinned)
  const parts = rest.map(noteItem)
  if (pinned.length) parts.unshift(div('list-label', 'pinned'), ...pinned.map(noteItem), ...(rest.length ? [div('list-label', 'other')] : []))
  if (!shown.length && notes.all.length) parts.push(div('list-empty', 'nothing here'))
  $('note-list').replaceChildren(...parts)
  const count = notes.all.length === 1 ? '1 note' : `${notes.all.length} notes`
  const archived = notes.all.filter(isArchived).length
  $('note-count').textContent = archived ? `${count}, ${archived} archived` : count
}

function renderPin(n) {
  $('note-pin').textContent = n.pinned ? '[unpin]' : '[pin]'
  $('note-pin').classList.toggle('toggled', n.pinned)
}

function renderChips(n) {
  $('tag-chips').replaceChildren(
    ...n.tags.map((t, i) => {
      const chip = document.createElement('span')
      chip.className = 'tag-chip'
      chip.textContent = t
      const remove = document.createElement('span')
      remove.className = 'tag-remove'
      remove.dataset.index = i
      remove.textContent = 'x'
      chip.append(remove)
      return chip
    }),
  )
}

function openNote(id) {
  const n = byId(id)
  notes.openId = n ? n.id : null
  $('editor').classList.toggle('hidden', !n)
  $('notes-empty').classList.toggle('hidden', !!n)
  $('note-title').value = n ? n.title : ''
  $('note-body').value = n ? n.body : ''
  $('tag-input').value = ''
  if (n) {
    renderPin(n)
    renderChips(n)
  }
  renderList()
}

async function update(id, patch) {
  const result = await api.updateNote(id, patch).catch(() => null)
  if (result?.ok) return result.note
  noteError(result)
  return null
}

// the page shows what was typed right away, main gets every change and saves a second after the last one
function edit(field) {
  const n = byId(notes.openId)
  if (!n) return
  n[field] = $(`note-${field}`).value
  n.hay = null
  n.updated = Date.now()
  renderList()
  update(n.id, { [field]: n[field] })
}

async function togglePin() {
  const n = byId(notes.openId)
  if (!n) return
  const pinned = !n.pinned
  const show = () => {
    if (n.id === notes.openId) renderPin(n)
    renderList()
  }
  // flipped right away, so a second click before the answer toggles back. undone if main refused
  n.pinned = pinned
  show()
  if (await update(n.id, { pinned })) return
  n.pinned = !pinned
  show()
}

// shown right away, then replaced by what main kept (trimmed, no repeats). put back if main refused
async function setTags(n, tags) {
  if (tags.length > MAX_TAGS) return toast(`a note can have at most ${MAX_TAGS} tags`, 'error')
  const before = n.tags
  n.tags = tags
  n.hay = null
  renderChips(n)
  renderList()
  const note = await update(n.id, { tags })
  n.tags = note ? note.tags : before
  n.hay = null
  if (note) n.updated = note.updated
  if (n.id === notes.openId) renderChips(n)
  renderList()
}

// the input takes one tag or several separated by commas
function addTags() {
  const n = byId(notes.openId)
  const input = $('tag-input')
  const added = input.value.split(',').map((t) => t.trim()).filter(Boolean)
  input.value = ''
  if (!n || !added.length) return
  const fresh = added.filter((t, i) => !hasTag(n, tagKey(t)) && added.findIndex((u) => tagKey(u) === tagKey(t)) === i)
  if (fresh.length) setTags(n, [...n.tags, ...fresh])
}

function removeTag(index) {
  const n = byId(notes.openId)
  if (n && index >= 0 && index < n.tags.length) setTags(n, n.tags.filter((_, i) => i !== index))
}

function setSearch(text) {
  $('note-search').value = text
  notes.words = text.toLowerCase().split(/\s+/).filter(Boolean)
}

async function newNote() {
  const result = await api.createNote().catch(() => null)
  if (!result?.ok) return noteError(result)
  notes.all.push(result.note)
  // a new note is empty, so a tag filter or a search would hide it
  notes.tag = null
  setSearch('')
  openNote(result.note.id)
  $('note-title').focus()
}

async function deleteOpen() {
  const n = byId(notes.openId)
  if (!n || !(await confirmModal(`delete "${label(n)}"?\nthis can not be undone.`))) return
  const result = await api.deleteNote(n.id).catch(() => null)
  // a note main no longer has is gone either way
  if (!result?.ok && result?.error !== 'no-note') return noteError(result)
  notes.all = notes.all.filter((x) => x !== n)
  // drops a tag filter that just lost its last note, before listed() reads it
  renderTags()
  // only from what is listed, so an archived note never opens in the main view
  openNote(listed()[0]?.id)
  toast('note deleted', 'success')
}

async function loadNotes() {
  const result = await api.listNotes().catch(() => null)
  if (!result?.ok) return noteError(result)
  notes.all = result.notes
  openNote(listed()[0]?.id)
}

// these three listen to mousedown, not click: leaving the tag input with text in it adds the tag and
// renders the list and the chips again, and a click whose target was replaced in between never arrives
const onPress = (id, fn) => $(id).addEventListener('mousedown', (e) => e.button === 0 && fn(e))
onPress('note-list', (e) => {
  const item = e.target.closest('.note-item')
  if (!item) return
  // a tag still in the input belongs to the note that is open now
  addTags()
  openNote(item.dataset.id)
})
$('note-title').addEventListener('input', () => edit('title'))
$('note-body').addEventListener('input', () => edit('body'))
// enter in the title moves on to the body
$('note-title').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return
  e.preventDefault()
  $('note-body').focus()
})
$('note-new').addEventListener('click', newNote)
$('note-new-empty').addEventListener('click', newNote)
$('note-delete').addEventListener('click', deleteOpen)
$('note-pin').addEventListener('click', togglePin)
$('tag-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ',') {
    e.preventDefault()
    addTags()
  } else if (e.key === 'Backspace' && !e.repeat && !e.target.value) {
    // not on key repeat: holding backspace to erase a half typed tag must not eat the tags before it
    removeTag((byId(notes.openId)?.tags.length ?? 0) - 1)
  }
})
$('tag-input').addEventListener('blur', addTags)
onPress('tag-chips', (e) => {
  if (e.target.classList.contains('tag-remove')) removeTag(Number(e.target.dataset.index))
})
$('note-search').addEventListener('input', (e) => {
  setSearch(e.target.value)
  renderList()
})
$('note-search').addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return
  setSearch('')
  renderList()
})
// ctrl+f jumps to the search while notes are open
document.addEventListener('keydown', (e) => {
  if (!e.ctrlKey || e.key.toLowerCase() !== 'f') return
  if (document.body.classList.contains('locked') || !$('modal-overlay').classList.contains('hidden')) return
  e.preventDefault()
  $('note-search').focus()
  $('note-search').select()
})
onPress('tag-list', (e) => {
  const item = e.target.closest('.tag-item')
  if (!item) return
  notes.tag = notes.tag === item.dataset.tag ? null : item.dataset.tag
  renderList()
})
// 'lost' comes after a lock whose last save failed, those changes are gone with the key
api.onSaveFailed((lost) =>
  toast(lost ? 'awa locked, but the last changes could not be saved' : 'saving failed, your last changes are not on disk yet', 'error', 10000),
)

// copy and cut. the page never writes the clipboard itself: main puts the text there with the flags that keep
// it out of win+v history and cloud sync, and clears it again later. a password field copies nothing
function selection() {
  const el = document.activeElement
  if (!el?.matches('input, textarea')) return { text: window.getSelection()?.toString() ?? '' }
  if (el.type === 'password') return { text: '' }
  // number inputs have no selection range, they copy their whole value and a cut leaves them as they are
  if (el.selectionStart === null) return { text: el.value }
  const { selectionStart: start, selectionEnd: end } = el
  return { text: el.value.slice(start, end), el, start, end }
}

let copying = false

async function privateCopy(e, cut) {
  e.preventDefault()
  // one at a time: a second cut of the same range would take out text that was never selected
  if (copying) return
  const { text, el, start, end } = selection()
  if (!text) return
  copying = true
  const result = await api.copyText(text).catch(() => null)
  copying = false
  if (!result?.ok) return toast('copying failed', 'error')
  // the text leaves the field only once it is on the clipboard, and only if the field still holds it there.
  // execCommand keeps undo working and fires the input event the editor saves from
  if (!cut || !el || el.readOnly || el !== document.activeElement || el.value.slice(start, end) !== text) return
  el.setSelectionRange(start, end)
  document.execCommand('delete')
}

document.addEventListener('copy', (e) => privateCopy(e, false))
document.addEventListener('cut', (e) => privateCopy(e, true))

// settings. main checks every value and owns the file, this page shows what main answered
const SETTING_ERRORS = {
  invalid: 'that value is not allowed',
  'hotkey-taken': 'another app already uses that hotkey',
  locked: 'awa is locked',
  failed: 'saving the settings failed',
}
let settingsShown = null

function renderSettings(s) {
  settingsShown = s
  $('set-idle').value = s.idleMinutes
  $('set-clip').value = s.clipboardSeconds
  $('set-hotkey').value = s.hotkey
  $('set-hotkey-note').textContent = !s.hotkey
    ? 'no hotkey, [lock] in the titlebar still works'
    : s.hotkeyActive
      ? 'works from any app, also while awa is in the background'
      : 'not active, another app already uses it. pick another one'
}

async function loadSettings() {
  const s = await api.getSettings().catch(() => null)
  if (!s) return toast('the settings could not be read', 'error')
  renderSettings(s)
  return s
}

// said once after unlock, the settings tab is not where one looks first
async function checkHotkey() {
  const s = await loadSettings()
  if (s?.hotkey && !s.hotkeyActive) toast(`the lock hotkey ${s.hotkey} is used by another app, pick another one in settings`, 'error', 10000)
}

// a refused value is put back to what main has now
async function saveSetting(patch) {
  const result = await api.setSettings(patch).catch(() => null)
  if (result?.ok) return renderSettings(result.settings)
  toast(SETTING_ERRORS[result?.error] ?? SETTING_ERRORS.failed, 'error')
  if (settingsShown) renderSettings(settingsShown)
  loadSettings()
}

for (const [id, name] of [['set-idle', 'idleMinutes'], ['set-clip', 'clipboardSeconds']]) {
  $(id).addEventListener('change', () => saveSetting({ [name]: Number($(id).value) }))
}

// the letter or digit the key types on this keyboard layout (a on azerty is KeyQ by position),
// by position only when the modifiers turn it into something else
function hotkeyKey(e) {
  const typed = e.key.length === 1 ? e.key.toUpperCase() : ''
  if (/^[A-Z0-9]$/.test(typed)) return typed
  if (/^Key[A-Z]$/.test(e.code)) return e.code.slice(3)
  if (/^Digit[0-9]$/.test(e.code)) return e.code.slice(5)
  return /^F([1-9]|1[0-9]|2[0-4])$/.test(e.code) ? e.code : null
}

// null until the combo is one main would take, lib/settings.js has the rule and is the check that counts
function accelerator(e) {
  const key = hotkeyKey(e)
  const mods = [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift'].filter(Boolean)
  const enough = key?.length > 1 ? e.ctrlKey || e.altKey : mods.length >= 2
  return key && enough ? [...mods, key].join('+') : null
}

$('set-hotkey').addEventListener('keydown', (e) => {
  if (e.key === 'Tab') return
  e.preventDefault()
  if (e.key === 'Escape') return e.target.blur()
  const combo = accelerator(e)
  if (!combo) return
  e.target.blur()
  saveSetting({ hotkey: combo })
})
$('set-hotkey-clear').addEventListener('click', () => saveSetting({ hotkey: '' }))

// screenshots and screen shares. main makes the window blank on every page load, unlock and lock,
// so this page starts blank too and shows only what main answered
const VISIBLE_ERRORS = { locked: 'awa is locked', failed: 'that could not be changed' }
let visible = false

function renderVisible(on) {
  visible = on
  $('set-visible').textContent = on ? '[visible]' : '[blank]'
  $('set-visible').classList.toggle('toggled', on)
  $('btn-visible').classList.toggle('hidden', !on)
}

async function setVisible(on) {
  const result = await api.setVisible(on).catch(() => null)
  if (!result?.ok) return toast(VISIBLE_ERRORS[result?.error] ?? VISIBLE_ERRORS.failed, 'error')
  renderVisible(result.visible)
  if (result.visible) toast('screenshots and screen shares can see awa until it locks')
}

$('set-visible').addEventListener('click', () => setVisible(!visible))
$('btn-visible').addEventListener('click', () => setVisible(false))

// import from standard notes. main picks and reads the file, this page only gets the counts and the titles it skipped
const IMPORT_ERRORS = {
  'not-sn': 'that is not a standard notes backup',
  'sn-encrypted': 'that backup is encrypted, download a decrypted one in standard notes',
  'too-big': 'that file is over 64 mb',
  locked: 'awa is locked',
  busy: 'an import is already running',
  failed: 'the import did not work',
}
const SKIP_REASONS = { super: 'super note', 'too-long': 'too long' }
let importing = false

function importSummary(r) {
  const parts = [`${r.added} added`]
  if (r.duplicates) parts.push(`${r.duplicates} already here`)
  if (r.trashed) parts.push(`${r.trashed} in the trash left out`)
  if (r.cut) parts.push(`${r.cut} with the title or tags cut short`)
  const lines = [parts.join(', ')]
  if (r.skipped.length) {
    lines.push(`${r.skipped.length} not imported, copy these over by hand:`)
    for (const s of r.skipped) lines.push(`${s.title || 'untitled'} (${SKIP_REASONS[s.reason] ?? s.reason})`)
  }
  return lines.join('\n')
}

async function importNotes() {
  if (importing) return
  importing = true
  $('set-import').textContent = '[importing...]'
  $('set-import-result').textContent = ''
  let result = null
  try {
    result = await api.importNotes()
  } catch {
    // result stays null and shows as 'failed'
  } finally {
    importing = false
    $('set-import').textContent = '[pick backup file]'
  }
  if (result?.canceled) return
  if (!result?.ok) {
    $('set-import-result').textContent = IMPORT_ERRORS[result?.error] ?? IMPORT_ERRORS.failed
    return
  }
  $('set-import-result').textContent = importSummary(result)
  if (!result.added) return
  await loadNotes()
  toast(result.added === 1 ? '1 note imported' : `${result.added} notes imported`, 'success')
}

$('set-import').addEventListener('click', importNotes)

// change password. main checks the current one again, this page never learns more than ok or a code
const PASS_FIELDS = ['pass-old', 'pass-new', 'pass-confirm']
const PASS_ERRORS = { 'wrong-password': 'the current password is wrong', locked: 'awa is locked' }
let changingPass = false

async function changePassword() {
  if (changingPass) return
  const [current, next, again] = PASS_FIELDS.map((id) => $(id).value)
  const error = (text) => {
    $('pass-error').textContent = text
  }
  if (!current) return error('type the current password')
  if (next.length < MIN_PASSWORD) return error(UNLOCK_ERRORS['weak-password'])
  if (next !== again) return error('the two new passwords are not the same')
  changingPass = true
  error('')
  $('pass-submit').textContent = '[changing...]'
  let result = null
  try {
    result = await api.changePassword(current, next)
  } catch {
    // result stays null and shows as 'failed'
  } finally {
    changingPass = false
    $('pass-submit').textContent = '[change password]'
  }
  if (!result?.ok) return error(PASS_ERRORS[result?.error] ?? UNLOCK_ERRORS[result?.error] ?? UNLOCK_ERRORS.failed)
  for (const id of PASS_FIELDS) $(id).value = ''
  toast('password changed', 'success')
}

$('pass-submit').addEventListener('click', changePassword)
for (const id of PASS_FIELDS) $(id).addEventListener('keydown', (e) => e.key === 'Enter' && changePassword())

// unlock and create screen. main checks the password, this page only ever learns ok or an error code
// same minimum as lib/session.js, which is the check that counts
const MIN_PASSWORD = 8
const UNLOCK_ERRORS = {
  'wrong-password': 'wrong password',
  'weak-password': `use at least ${MIN_PASSWORD} characters`,
  'long-password': 'that password is too long',
  busy: 'still working, try again in a moment',
  corrupt: 'the vault file is damaged and no backup opens',
  exists: 'a vault already exists',
  missing: 'no vault found',
  locked: 'awa locked again while opening, try once more',
  failed: 'something went wrong',
}
const unlock = { mode: null, busy: false }

function showUnlock(mode) {
  const create = mode === 'create'
  unlock.mode = mode
  document.body.classList.add('locked')
  $('unlock-screen').classList.remove('hidden')
  $('unlock-title').textContent = create ? 'create a password for your notes' : 'awa is locked'
  $('unlock-confirm').classList.toggle('hidden', !create)
  $('unlock-warning').classList.toggle('hidden', !create)
  $('unlock-submit').textContent = create ? '[create]' : '[unlock]'
  $('unlock-error').textContent = ''
  $('unlock-password').focus()
}

function hideUnlock() {
  $('unlock-password').value = ''
  $('unlock-confirm').value = ''
  $('unlock-screen').classList.add('hidden')
  document.body.classList.remove('locked')
}

async function submitUnlock() {
  if (unlock.busy) return
  const create = unlock.mode === 'create'
  const password = $('unlock-password').value
  const error = (text) => {
    $('unlock-error').textContent = text
    $('unlock-password').select()
  }
  if (!password) return error(create ? UNLOCK_ERRORS['weak-password'] : '')
  if (create && password.length < MIN_PASSWORD) return error(UNLOCK_ERRORS['weak-password'])
  if (create && password !== $('unlock-confirm').value) return error('the two passwords are not the same')

  unlock.busy = true
  $('unlock-error').textContent = ''
  $('unlock-submit').textContent = create ? '[creating...]' : '[unlocking...]'
  let result = null
  try {
    result = await (create ? api.createVault(password) : api.unlockVault(password))
  } catch {
    // result stays null and shows as 'failed'
  } finally {
    unlock.busy = false
  }
  if (result?.ok) {
    hideUnlock()
    if (result.restoredFrom) toast(`vault.awa could not be opened, awa opened ${result.restoredFrom} instead`, 'error', 10000)
    checkHotkey()
    return loadNotes()
  }
  // the vault appeared or vanished since boot, switch to the screen that fits
  if (result?.error === 'exists') showUnlock('unlock')
  else if (result?.error === 'missing') showUnlock('create')
  else $('unlock-submit').textContent = create ? '[create]' : '[unlock]'
  error(UNLOCK_ERRORS[result?.error] ?? UNLOCK_ERRORS.failed)
}

// main reloads this page in a new process right after, this only clears the screen in the meantime
api.onLocked(() => {
  $('modal-overlay').classList.add('hidden')
  for (const id of PASS_FIELDS) $(id).value = ''
  renderVisible(false)
  notes.all = []
  setSearch('')
  openNote(null)
  showTab('notes', false)
  showUnlock('unlock')
})

$('unlock-submit').addEventListener('click', submitUnlock)
for (const id of ['unlock-password', 'unlock-confirm']) {
  $(id).addEventListener('keydown', (e) => e.key === 'Enter' && submitUnlock())
}

showTab('notes', false)
api
  .vaultStatus()
  .catch(() => 'locked')
  .then((status) => {
    if (status !== 'unlocked') return showUnlock(status === 'none' ? 'create' : 'unlock')
    hideUnlock()
    checkHotkey()
    return loadNotes()
  })
