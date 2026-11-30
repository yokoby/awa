const { contextBridge, ipcRenderer } = require('electron')

// the only channels the renderer can reach. a helper built on any other name throws when preload runs
const channels = new Set([
  'win:minimize', 'win:maximize', 'win:close',
  'app:lock', 'app:locked', 'app:set-visible', 'settings:get', 'settings:set',
  'vault:status', 'vault:create', 'vault:unlock', 'vault:change-password',
  'notes:list', 'notes:create', 'notes:update', 'notes:delete', 'notes:import', 'notes:save-failed',
  'clip:copy',
])
const allow = (channel) => {
  if (!channels.has(channel)) throw new Error(`ipc channel not allowed: ${channel}`)
  return channel
}

const send = (channel) => (allow(channel), (...args) => ipcRenderer.send(channel, ...args))
const invoke = (channel) => (allow(channel), (...args) => ipcRenderer.invoke(channel, ...args))
// braces on purpose: on() returns ipcRenderer, which must not go back to the page
const listen = (channel) => (allow(channel), (fn) => { ipcRenderer.on(channel, (_e, ...args) => fn(...args)) })

contextBridge.exposeInMainWorld('api', {
  minimize: send('win:minimize'),
  maximize: send('win:maximize'),
  close: send('win:close'),
  lock: send('app:lock'),
  onLocked: listen('app:locked'),
  setVisible: invoke('app:set-visible'),
  getSettings: invoke('settings:get'),
  setSettings: invoke('settings:set'),
  vaultStatus: invoke('vault:status'),
  createVault: invoke('vault:create'),
  unlockVault: invoke('vault:unlock'),
  changePassword: invoke('vault:change-password'),
  listNotes: invoke('notes:list'),
  createNote: invoke('notes:create'),
  updateNote: invoke('notes:update'),
  deleteNote: invoke('notes:delete'),
  importNotes: invoke('notes:import'),
  onSaveFailed: listen('notes:save-failed'),
  copyText: invoke('clip:copy'),
})
