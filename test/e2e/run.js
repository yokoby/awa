// starts test/e2e/boot.js, which loads lock.js (or the suite named as the first argument, `clip`), in electron with a
// throwaway userData folder, and removes the folder once electron has exited (chromium holds files in it until then)
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import electron from 'electron'

const here = path.dirname(fileURLToPath(import.meta.url))
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'awa-e2e-'))
const env = { ...process.env, AWA_E2E_USER_DATA: userData }
// with this set electron runs as plain node
delete env.ELECTRON_RUN_AS_NODE

const child = spawn(electron, [path.join(here, 'boot.js'), ...process.argv.slice(2, 3)], { env, stdio: 'inherit' })
const kill = setTimeout(() => child.kill(), 15 * 60 * 1000)
child.on('exit', (code) => {
  clearTimeout(kill)
  // a moment for the renderer and gpu processes to let go of their files
  setTimeout(() => {
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    process.exitCode = code ?? 1
  }, 500)
})
