// Runs sync inside the app: sign-in, when to sync, one run at a time, and the status shown in Settings.
const path = require('node:path');
const { app, dialog, net, safeStorage, shell } = require('electron');
const { getDb } = require('../../database/connection.cjs');
const repo = require('../../database/syncRepository.cjs');
const { getSetting } = require('../settings.cjs');
const audio = require('../audioService.cjs');
const { createAuth, readClientConfig } = require('../google/auth.cjs');
const { createDrive } = require('../google/drive.cjs');
const { createSyncEngine } = require('./engine.cjs');

const CLIENT_CONFIG_FILE = path.join(__dirname, '..', '..', 'google-client.json');
const START_DELAY_MS = 3000;
const CHANGE_DELAY_MS = 10_000;
const INTERVAL_MS = 5 * 60_000;

let auth;
let engine;
let listeners = { onStatus: () => {}, onDataChanged: () => {}, getWindow: () => undefined };
let interval = null;
let changeTimer = null;
let queue = Promise.resolve(); // sync, restore and sign-out never overlap
let waiting = false; // a run is queued but hasn't started
let state = { signingIn: false, syncing: false, needsSignIn: false, error: null };

function getStatus() {
  return {
    configured: auth.isConfigured(),
    email: auth.getEmail(),
    lastSyncedAt: repo.getMeta(getDb(), 'lastSyncedAt'),
    ...state,
  };
}

function setState(patch) {
  state = { ...state, ...patch };
  listeners.onStatus(getStatus());
}

function enqueue(task) {
  const result = queue.then(task);
  queue = result.catch(() => {});
  return result;
}

function describe(error) {
  if (error.code === 'invalid_grant') return 'Google sign-in has expired. Sign in again.';
  if (/net::|fetch failed|timeout|aborted/i.test(`${error.message} ${error.name}`)) {
    return 'No connection to Google. Will try again.';
  }
  return error.message;
}

const canSync = () => auth.isConfigured() && Boolean(auth.getEmail()) && !state.signingIn;

async function runOnce() {
  await auth.ready;
  if (!canSync()) return;
  setState({ syncing: true });
  try {
    const { changed, warning } = await engine.run();
    repo.setMeta(getDb(), 'lastSyncedAt', new Date().toISOString());
    setState({ syncing: false, needsSignIn: false, error: warning });
    if (changed > 0) listeners.onDataChanged();
  } catch (error) {
    console.error('Sync failed', error);
    setState({ syncing: false, needsSignIn: error.code === 'invalid_grant', error: describe(error) });
  }
}

function syncNow() {
  clearTimeout(changeTimer);
  // A run that hasn't started yet will already include everything.
  if (waiting) return queue;
  waiting = true;
  return enqueue(() => {
    waiting = false;
    return runOnce();
  });
}

/** Call after any change the user makes; syncs once they pause. */
function scheduleSync() {
  if (!auth || !canSync()) return;
  clearTimeout(changeTimer);
  changeTimer = setTimeout(syncNow, CHANGE_DELAY_MS);
}

async function signIn() {
  setState({ signingIn: true, error: null });
  try {
    const account = await auth.signIn();
    const db = getDb();
    const previous = repo.getMeta(db, 'accountEmail');
    if (previous && previous !== account.email) {
      const { response } = await dialog.showMessageBox(listeners.getWindow(), {
        type: 'warning',
        buttons: ['Cancel', 'Use this account'],
        defaultId: 0,
        cancelId: 0,
        message: `This PC was synced with ${previous}`,
        detail: `The notes on this PC will also be copied to ${account.email}.`,
      });
      if (response !== 1) {
        await auth.revoke(account.refreshToken).catch(() => {});
        return { ok: false, error: 'Sign-in was cancelled' };
      }
      repo.resetSyncState(db);
    }
    await auth.save(account);
    repo.setMeta(db, 'accountEmail', account.email);
    setState({ needsSignIn: false });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: describe(error) };
  } finally {
    setState({ signingIn: false });
    syncNow();
  }
}

async function signOut() {
  clearTimeout(changeTimer);
  await enqueue(() => auth.signOut());
  setState({ needsSignIn: false, error: null });
  return { ok: true };
}

/** For actions started from Settings: reports the problem instead of throwing. */
async function attempt(task) {
  if (!canSync()) return { ok: false, error: 'Sign in with Google first' };
  try {
    return { ok: true, ...(await enqueue(task)) };
  } catch (error) {
    console.error(error);
    return { ok: false, error: describe(error) };
  }
}

const listBackups = () => attempt(async () => ({ backups: await engine.listBackups() }));

async function restore(backupId) {
  const result = await attempt(async () => ({ restored: await engine.restore(backupId) }));
  if (result.ok && result.restored > 0) {
    listeners.onDataChanged();
    syncNow();
  }
  return result;
}

function start(callbacks) {
  listeners = callbacks;
  const fetch = (url, options) => net.fetch(url, options);
  auth = createAuth({
    clientConfig: readClientConfig(CLIENT_CONFIG_FILE),
    tokenFile: path.join(app.getPath('userData'), 'google-auth.bin'),
    safeStorage,
    openExternal: (url) => shell.openExternal(url),
    fetch,
  });
  engine = createSyncEngine({
    db: getDb(),
    drive: createDrive({ getAccessToken: auth.getAccessToken, fetch }),
    resolveRecordingPath: audio.resolveRecordingPath,
    includeRecordings: () => getSetting('syncRecordings'),
  });
  auth.ready.then(() => setState({})); // show the signed-in account
  setTimeout(syncNow, START_DELAY_MS);
  interval = setInterval(syncNow, INTERVAL_MS);
}

function stop() {
  clearInterval(interval);
  clearTimeout(changeTimer);
  auth?.cancelSignIn();
}

module.exports = {
  start,
  stop,
  getStatus,
  syncNow,
  scheduleSync,
  signIn,
  cancelSignIn: () => auth.cancelSignIn(),
  signOut,
  listBackups,
  restore,
};
