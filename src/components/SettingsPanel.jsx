import { useCallback, useEffect, useState } from 'react';
import { ArrowLeft, Cloud, LogIn, LogOut, RefreshCw, RotateCcw, Settings } from 'lucide-react';
import { formatLongDate, formatTime } from '../lib/format.js';

const api = window.quickCapture;

function SettingToggle({ label, hint, checked, onChange }) {
  return (
    <label className="setting-toggle">
      <span>
        {label}
        {hint && <small>{hint}</small>}
      </span>
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
    </label>
  );
}

function syncSummary(status) {
  if (status.syncing) return 'Syncing…';
  if (!status.lastSyncedAt) return 'Not synced yet';
  return `Last synced ${formatLongDate(status.lastSyncedAt)}, ${formatTime(status.lastSyncedAt)}`;
}

/** A backup's day ('2026-01-31') as a readable date in local time. */
const backupLabel = (day) => formatLongDate(`${day}T12:00:00`);

/** Google account, sync, restore and general options. Loads and saves its own data. */
export function SettingsPanel({ notify, onClose }) {
  const [settings, setSettings] = useState(null);
  const [status, setStatus] = useState(null);
  const [backups, setBackups] = useState(null); // null until "Restore" is opened
  const [busy, setBusy] = useState(false);

  const loadSettings = useCallback(
    () =>
      api.settings
        .get()
        .then(setSettings)
        .catch((error) => notify(`Could not load settings: ${error.message}`, 'error')),
    [notify]
  );

  useEffect(() => {
    loadSettings();
    return api.settings.onChanged(loadSettings); // e.g. changed from the tray menu
  }, [loadSettings]);

  useEffect(() => {
    api.sync
      .status()
      .then(setStatus)
      .catch((error) => notify(`Could not load sync status: ${error.message}`, 'error'));
    return api.sync.onStatus(setStatus);
  }, [notify]);

  const change = (key) => async (value) => {
    try {
      setSettings(await api.settings.set(key, value));
    } catch (error) {
      notify(`Could not change the setting: ${error.message}`, 'error');
    }
  };

  const signIn = async () => {
    const result = await api.sync.signIn();
    if (!result.ok) notify(result.error, 'error');
  };

  const signOut = async () => {
    if (!window.confirm('Sign out? Your notes stay on this PC and in your Google Drive.')) return;
    setBackups(null);
    await api.sync.signOut();
  };

  const showBackups = async () => {
    setBusy(true);
    const result = await api.sync.listBackups();
    setBusy(false);
    if (result.ok) setBackups(result.backups);
    else notify(result.error, 'error');
  };

  const restore = async (backup) => {
    const question = `Bring back everything from ${backupLabel(backup.day)} that has been deleted since? Nothing you have now is changed.`;
    if (!window.confirm(question)) return;
    setBusy(true);
    const result = await api.sync.restore(backup.id);
    setBusy(false);
    if (!result.ok) notify(result.error, 'error');
    else if (result.restored === 0) notify('Nothing was missing');
    else notify(`Restored ${result.restored} ${result.restored === 1 ? 'item' : 'items'}`);
  };

  const signedIn = Boolean(status?.email);

  const account = status && (
    <section className="setting-card">
      <h3>
        <Cloud size={14} /> Google sync and backup
      </h3>
      {!status.configured ? (
        <p>Sync is not set up in this copy of QuickCapture.</p>
      ) : !signedIn ? (
        <>
          <p>
            Save your notes, to-dos, reminders and recordings in your own Google Drive, and use them on your other PCs.
          </p>
          {status.signingIn ? (
            <div className="setting-row">
              <span>Finish signing in in your browser…</span>
              <button onClick={() => api.sync.cancelSignIn()}>Cancel</button>
            </div>
          ) : (
            <button className="primary" onClick={signIn}>
              <LogIn size={14} /> Sign in with Google
            </button>
          )}
        </>
      ) : (
        <>
          <div className="setting-row">
            <strong>{status.email}</strong>
            <button onClick={signOut}>
              <LogOut size={13} /> Sign out
            </button>
          </div>
          <div className="setting-row">
            <span role="status">{syncSummary(status)}</span>
            {status.needsSignIn ? (
              <button className="primary" onClick={signIn} disabled={status.signingIn}>
                <LogIn size={13} /> Sign in again
              </button>
            ) : (
              <button onClick={() => api.sync.now()} disabled={status.syncing}>
                <RefreshCw size={13} /> Sync now
              </button>
            )}
          </div>
        </>
      )}
      {status.error && <p className="error-text">{status.error}</p>}
      {signedIn && settings && (
        <SettingToggle
          label="Include voice recordings"
          hint="Uses more of your Google storage"
          checked={settings.syncRecordings}
          onChange={change('syncRecordings')}
        />
      )}
    </section>
  );

  const restoreSection = signedIn && (
    <section className="setting-card">
      <h3>
        <RotateCcw size={14} /> Restore deleted items
      </h3>
      {backups === null ? (
        <button onClick={showBackups} disabled={busy}>
          {busy ? 'Loading…' : 'Show backups'}
        </button>
      ) : backups.length === 0 ? (
        <p>No backups yet. One is made each day you use the app.</p>
      ) : (
        <ul className="backup-list">
          {backups.map((backup) => (
            <li key={backup.id} className="setting-row">
              <span>{backupLabel(backup.day)}</span>
              <button onClick={() => restore(backup)} disabled={busy}>
                Restore
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );

  return (
    <div className="panel todo-panel">
      <header className="todo-header drag-region">
        <span className="editor-icon">
          <Settings size={14} />
        </span>
        <h2>Settings</h2>
      </header>

      <div className="setting-list">
        {account}
        {restoreSection}
        {settings && (
          <section className="setting-card">
            <h3>General</h3>
            <SettingToggle label="Start with Windows" checked={settings.launchAtLogin} onChange={change('launchAtLogin')} />
            <SettingToggle label="Keyboard shortcuts" checked={settings.shortcutsEnabled} onChange={change('shortcutsEnabled')} />
          </section>
        )}
      </div>

      <div className="actions-row">
        <button className="ghost back-btn" onClick={onClose} title="Back (Esc)">
          <ArrowLeft size={14} /> Back
        </button>
      </div>
    </div>
  );
}
