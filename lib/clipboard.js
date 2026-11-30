// copies out of awa. the text goes on the clipboard in ONE write together with the three windows formats that
// keep it out of win+v history, cloud clipboard sync and clipboard monitors. two writes would each replace the
// whole clipboard, so text and formats have to land together.
// it is cleared again after the set seconds, and on lock and quit, but only while the clipboard still holds it:
// whatever another app copied since then is left alone
import { clipboard, ClipboardItem } from 'electron'
import crypto from 'node:crypto'
import { DEFAULTS } from './settings.js'

const PRIVATE = ['CanIncludeInClipboardHistory', 'CanUploadToCloudClipboard', 'ExcludeClipboardContentFromMonitorProcessing']
const osFormat = (name) => `electron application/osclipboard;format="${name}"`
// the longest selection a note can give, its body. same number as LIMITS.body in lib/session.js
const MAX_CHARS = 1_000_000
const TRIES = 5
const RETRY_MS = 1000
const LATER_MS = 30_000

let clearMs = DEFAULTS.clipboardSeconds * 1000
// what awa may have left on the clipboard, as hashes: main keeps no copy of the text itself.
// more than one only after a write that failed, when either the old or the new text can be there
const placed = new Set()
let timer = null
let queue = Promise.resolve()

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// line ends do not count, windows wants \r\n and the page hands over \n
const plain = (text) => text.replaceAll('\r', '')
const mark = (text) => crypto.createHash('sha256').update(plain(text)).digest('hex')

// clipboard calls run one after another, so a clear never reads the clipboard in the middle of a copy
function queued(fn) {
  const run = queue.then(fn)
  queue = run.catch(() => {})
  return run
}

// a new value counts from the next copy on
export function setClearSeconds(seconds) {
  clearMs = seconds * 1000
}

function schedule(ms) {
  clearTimeout(timer)
  timer = setTimeout(clear, ms)
}

// false for something that is not text awa could have shown. never writeText, that one goes into the history.
// text with a nul in it is refused, windows would cut it there and the clear would not know it again
export function copy(text) {
  if (typeof text !== 'string' || !text || text.length > MAX_CHARS || text.includes('\0')) return Promise.resolve(false)
  return queued(async () => {
    const id = mark(text)
    placed.add(id)
    // a zero dword says no to history and to cloud sync, the third only has to be there
    const flags = Object.fromEntries(PRIVATE.map((name) => [osFormat(name), new Blob([new Uint8Array(4)])]))
    try {
      // \r\n like every windows copy, other programs would show bare \n as one line
      await clipboard.write([new ClipboardItem({ 'text/plain': plain(text).replaceAll('\n', '\r\n'), ...flags })])
    } catch (e) {
      // what was copied before may still be there, so its clear stays due
      schedule(clearMs)
      throw e
    }
    placed.clear()
    placed.add(id)
    schedule(clearMs)
    return true
  })
}

// awa's text with the flags still on it. another app copying the very same text puts no flags there
async function stillOurs() {
  const text = await clipboard.readText()
  if (!text || !placed.has(mark(text))) return false
  for (const name of PRIVATE) if (!(await clipboard.has(osFormat(name)))) return false
  return true
}

// empties the clipboard if it still holds awa's text. never rejects. a clipboard another program holds open
// makes it fail: it tries a few times before it resolves, so a quit that waits for it has really tried, and
// after that again every half minute and on the next lock.
// between the check and the clear another app could copy something that is then lost, the api has no way around that
export function clear() {
  return queued(async () => {
    clearTimeout(timer)
    timer = null
    if (!placed.size) return
    for (let tries = 0; tries < TRIES; tries++) {
      if (tries) await sleep(RETRY_MS)
      try {
        if (await stillOurs()) {
          await clipboard.clear()
          if (await stillOurs()) throw new Error('still there after the clear')
        }
        placed.clear()
        return
      } catch (e) {
        console.error('clipboard:', e.code ?? e.message)
      }
    }
    schedule(LATER_MS)
  })
}
