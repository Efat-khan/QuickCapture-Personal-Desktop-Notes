const { contextBridge, ipcRenderer } = require('electron');

/** Subscribes to a message from the main process; returns a function that unsubscribes. */
function subscribe(channel, callback) {
  const listener = (_, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('quickCapture', {
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    set: (key, value) => ipcRenderer.invoke('settings:set', key, value),
    onChanged: (callback) => subscribe('settings:changed', callback),
  },
  sync: {
    status: () => ipcRenderer.invoke('sync:status'),
    signIn: () => ipcRenderer.invoke('sync:sign-in'),
    cancelSignIn: () => ipcRenderer.invoke('sync:cancel-sign-in'),
    signOut: () => ipcRenderer.invoke('sync:sign-out'),
    now: () => ipcRenderer.invoke('sync:now'),
    listBackups: () => ipcRenderer.invoke('sync:list-backups'),
    restore: (backupId) => ipcRenderer.invoke('sync:restore', backupId),
    onStatus: (callback) => subscribe('sync:status-changed', callback),
    /** Notes, to-dos or reminders changed because of another PC or a restore. */
    onDataChanged: (callback) => subscribe('data:changed', callback),
  },
  app: {
    setMode: (mode) => ipcRenderer.invoke('app:set-mode', mode),
    hideWidget: () => ipcRenderer.invoke('app:hide-widget'),
    minimize: () => ipcRenderer.invoke('app:minimize'),
    getShortcuts: () => ipcRenderer.invoke('app:get-shortcuts'),
    setWidget: (state) => ipcRenderer.invoke('app:set-widget', state),
    dragWidget: (phase) => ipcRenderer.invoke('app:drag-widget', phase),
    onTrayAction: (callback) => {
      const channel = 'tray:action';
      const listener = (_, payload) => callback(payload);
      ipcRenderer.on(channel, listener);
      return () => ipcRenderer.removeListener(channel, listener);
    },
  },
  notes: {
    list: (filters) => ipcRenderer.invoke('notes:list', filters),
    create: (payload) => ipcRenderer.invoke('notes:create', payload),
    update: (id, payload, base) => ipcRenderer.invoke('notes:update', id, payload, base),
    delete: (id) => ipcRenderer.invoke('notes:delete', id),
  },
  audio: {
    save: (arrayBuffer, title, durationSeconds) =>
      ipcRenderer.invoke('audio:save', arrayBuffer, title, durationSeconds),
  },
  todos: {
    list: (day) => ipcRenderer.invoke('todos:list', day),
    create: (day, text) => ipcRenderer.invoke('todos:create', day, text),
    update: (id, patch) => ipcRenderer.invoke('todos:update', id, patch),
    delete: (id) => ipcRenderer.invoke('todos:delete', id),
    clearDone: (day) => ipcRenderer.invoke('todos:clear-done', day),
    openBefore: (day) => ipcRenderer.invoke('todos:open-before', day),
    carryOver: (day) => ipcRenderer.invoke('todos:carry-over', day),
  },
  reminders: {
    list: () => ipcRenderer.invoke('reminders:list'),
    due: () => ipcRenderer.invoke('reminders:due'),
    create: (text, remindAt) => ipcRenderer.invoke('reminders:create', text, remindAt),
    update: (id, patch) => ipcRenderer.invoke('reminders:update', id, patch),
    delete: (id) => ipcRenderer.invoke('reminders:delete', id),
    onChanged: (callback) => {
      const channel = 'reminders:changed';
      const listener = () => callback();
      ipcRenderer.on(channel, listener);
      return () => ipcRenderer.removeListener(channel, listener);
    },
  },
  files: {
    showInFolder: (relativePath) => ipcRenderer.invoke('files:show-in-folder', relativePath),
    openDataFolder: () => ipcRenderer.invoke('files:open-data-folder'),
    openRecordingsFolder: () => ipcRenderer.invoke('files:open-recordings-folder'),
  },
});
