// reads a decrypted standard notes backup (the json in "Standard Notes Backup and Import File.txt") and turns it
// into awa notes. pure: no files, no session. session.importNotes checks the result again before it adds anything
import { LIMITS } from './session.js'
import { VaultError } from './vault.js'

const SN = 'org.standardnotes.sn'

const str = (v) => (typeof v === 'string' ? v : '')
const list = (v) => (Array.isArray(v) ? v : [])
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const time = (v, fallback) => {
  const t = typeof v === 'string' ? Date.parse(v) : NaN
  return Number.isFinite(t) ? t : fallback
}

// what cleanTags in session would fold together counts once, and what it would refuse is cut instead.
// cut says whether a tag was shortened or dropped for that
function fitTags(tags) {
  const seen = new Set()
  const out = []
  let cut = false
  for (const t of tags) {
    const folded = t.trim().replace(/\s+/g, ' ')
    const tag = folded.slice(0, LIMITS.tag).trim()
    if (!tag || seen.has(tag.toLowerCase())) continue
    if (tag !== folded) cut = true
    seen.add(tag.toLowerCase())
    out.push(tag)
  }
  if (out.length > LIMITS.tags) cut = true
  return { tags: out.slice(0, LIMITS.tags), cut }
}

// note uuid -> titles of the tags that point at it
function tagsByNote(items) {
  const byNote = new Map()
  for (const item of items) {
    if (item?.content_type !== 'Tag' || !isObject(item.content) || item.content.trashed) continue
    const title = str(item.content.title)
    if (!title.trim()) continue
    for (const ref of list(item.content.references)) {
      if (ref?.content_type !== 'Note' || typeof ref.uuid !== 'string') continue
      if (!byNote.has(ref.uuid)) byNote.set(ref.uuid, [])
      byNote.get(ref.uuid).push(title)
    }
  }
  return byNote
}

// returns { notes, skipped, trashed, cut }. skipped lists the notes left out by title, cut counts the ones whose
// title or tags had to be shortened. throws VaultError not-sn, or sn-encrypted for a backup that is still encrypted
export function parse(text) {
  let backup
  try {
    // a file saved again by an editor may start with a byte order mark, which json refuses
    backup = JSON.parse(text.replace(/^﻿/, ''))
  } catch {
    throw new VaultError('not-sn')
  }
  if (!isObject(backup) || !Array.isArray(backup.items)) throw new VaultError('not-sn')
  const items = backup.items
  const noteItems = items.filter((item) => item?.content_type === 'Note')
  // an encrypted backup has the same items, with each content as a ciphertext string
  if (noteItems.some((item) => typeof item.content === 'string')) throw new VaultError('sn-encrypted')

  const byNote = tagsByNote(items)
  const now = Date.now()
  const out = { notes: [], skipped: [], trashed: 0, cut: 0 }
  for (const item of noteItems) {
    const c = item.content
    if (!isObject(c)) continue
    if (c.trashed) {
      out.trashed += 1
      continue
    }
    const title = str(c.title)
    const shown = title.slice(0, LIMITS.title)
    // a super note's text is the editor's json, not something to read
    if (c.noteType === 'super') {
      out.skipped.push({ title: shown, reason: 'super' })
      continue
    }
    const body = str(c.text)
    if (body.length > LIMITS.body) {
      out.skipped.push({ title: shown, reason: 'too-long' })
      continue
    }
    const app = isObject(c.appData?.[SN]) ? c.appData[SN] : {}
    // awa has no archive, an archived note comes in with a tag instead
    const { tags, cut } = fitTags([...(byNote.get(item.uuid) ?? []), ...(app.archived === true ? ['archived'] : [])])
    if (cut || title.length > LIMITS.title) out.cut += 1
    out.notes.push({
      title: shown,
      body,
      tags,
      pinned: app.pinned === true,
      created: time(item.created_at, now),
      updated: time(app.client_updated_at, time(item.updated_at, now)),
    })
  }
  return out
}
