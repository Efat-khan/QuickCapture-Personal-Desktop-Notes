const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const {
  app,
  BrowserWindow,
  globalShortcut,
  ipcMain,
  Tray,
  Menu,
  nativeImage,
  protocol,
  net,
  screen,
  session,
  shell,
} = require('electron');
const { runMigrations } = require('./database/migrations.cjs');
const { closeDb } = require('./database/connection.cjs');
const notes = require('./database/noteRepository.cjs');
const todos = require('./database/todoRepository.cjs');
const reminders = require('./database/reminderRepository.cjs');
const reminderScheduler = require('./services/reminderScheduler.cjs');
const { showReminderAlert, getReminderAlertWindow, closeReminderAlert } = require('./services/reminderAlertWindow.cjs');
const audio = require('./services/audioService.cjs');
const { getSetting, setSetting } = require('./services/settings.cjs');
const syncService = require('./services/sync/syncService.cjs');
const { MAX_TITLE_LENGTH, MAX_CONTENT_LENGTH, MAX_TODO_LENGTH, MAX_AUDIO_BYTES } = require('./limits.cjs');
const { isLaunchAtLoginEnabled, setLaunchAtLogin } = require('./services/startup.cjs');

const DEV_SERVER_URL = 'http://localhost:5173';
const isDev = process.argv.includes('--dev');
// Set when Windows starts the app at login: stay in the tray until the user needs it.
let startHidden = process.argv.includes('--hidden');
const AUDIO_SCHEME = 'qc-audio';
// Must match "appId" in package.json: Windows uses it for notifications and taskbar pinning.
const APP_USER_MODEL_ID = 'com.efatkhan.quickcapture';
const ASSETS_DIR = path.join(__dirname, 'assets');

const MAX_SEARCH_LENGTH = 200;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
// Matches the #hash that src/main.jsx uses to render the reminder pop-up instead of the app.
const REMINDER_ALERT_HASH = 'reminder-alert';

const windowModes = {
  // The widget's resting size: just the logo. It grows while open (see widgetBounds).
  pill: { width: 44, height: 44, resizable: false, alwaysOnTop: true },
  todo: { width: 420, height: 560, resizable: false, alwaysOnTop: true },
  reminders: { width: 420, height: 560, resizable: false, alwaysOnTop: true },
  popup: { width: 460, height: 300, resizable: false, alwaysOnTop: true },
  editor: { width: 520, height: 420, resizable: false, alwaysOnTop: true },
  voice: { width: 520, height: 420, resizable: false, alwaysOnTop: true },
  library: { width: 460, height: 560, resizable: false, alwaysOnTop: true },
  // Not on top, so it doesn't cover the browser window used to sign in to Google.
  settings: { width: 420, height: 560, resizable: false, alwaysOnTop: false },
  // The dashboard is a normal window: pinning a 1080x760 window above everything else gets in the way.
  dashboard: { width: 1080, height: 760, resizable: true, alwaysOnTop: false },
};

// Must run before the app is ready. Serves recordings to the renderer (file:// is blocked from the dev server origin).
protocol.registerSchemesAsPrivileged([
  { scheme: AUDIO_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

let mainWindow = null;
let tray = null;
let isQuitting = false;
let currentMode = 'pill';
let compactPosition = null; // where the user put the widget; every compact window opens from here
let applyingBounds = false; // true while the app itself moves/resizes the window
let saveStateTimer = null;

// System-wide shortcuts. Ctrl+Alt combinations avoid clashing with everyday app shortcuts
// such as Ctrl+Shift+N/T/R in browsers and editors.
const SHORTCUTS = [
  { action: 'open-text', accelerator: 'CommandOrControl+Alt+N', label: 'New Text Note' },
  { action: 'toggle-recording', accelerator: 'CommandOrControl+Alt+R', label: 'Start / Stop Recording', focus: false },
  { action: 'open-todo', accelerator: 'CommandOrControl+Alt+T', label: "Today's To-do List" },
  { action: 'open-library', accelerator: 'CommandOrControl+Alt+L', label: 'Notes & Recordings' },
  { action: 'open-reminders', accelerator: 'CommandOrControl+Alt+M', label: 'Reminders' },
  { action: 'toggle-widget', accelerator: 'CommandOrControl+Alt+Space', label: 'Show / Hide Widget' },
];
let failedShortcuts = [];

// The widget is only its logo until clicked. Its (transparent) window is just big enough for what is
// showing: wider for the feature bar or a message, taller while a message is shown under it.
// It opens to the right and downwards, or the other way when it sits at that edge of the screen.
const LOGO_SIZE = windowModes.pill.width;
const WIDGET_BAR_WIDTH = 304;
const WIDGET_TOAST_SPACE = 44;
const CLOSED_WIDGET = { open: false, toast: false, side: 'right', placement: 'below' };
let widget = { ...CLOSED_WIDGET };
let widgetDrag = null; // { cursor, logo } while the widget is being dragged by its logo

/* ---------- window state ---------- */

function getStateFilePath() {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function isPositionOnScreen(x, y) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  return screen.getAllDisplays().some(({ workArea: a }) => x >= a.x && y >= a.y && x < a.x + a.width - 40 && y < a.y + a.height - 20);
}

function readWindowState() {
  try {
    const { x, y } = JSON.parse(fs.readFileSync(getStateFilePath(), 'utf8'));
    // A saved position on a monitor that is no longer connected would put the widget off-screen.
    return isPositionOnScreen(x, y) ? { x, y } : {};
  } catch {
    return {};
  }
}

function writeWindowState() {
  clearTimeout(saveStateTimer);
  saveStateTimer = null;
  if (!compactPosition) return;
  try {
    fs.writeFileSync(getStateFilePath(), JSON.stringify(compactPosition));
  } catch (error) {
    console.error('Failed to save window state', error);
  }
}

/** Where the logo is within the widget window: the point the widget is anchored to. */
function logoPosition({ x, y, width, height }) {
  return {
    x: widget.side === 'left' ? x + width - LOGO_SIZE : x,
    y: widget.placement === 'above' ? y + height - LOGO_SIZE : y,
  };
}

function setCompactPosition(position) {
  compactPosition = position;
  // Called continuously while dragging; write once the window settles.
  clearTimeout(saveStateTimer);
  saveStateTimer = setTimeout(writeWindowState, 500);
}

function rememberCompactPosition() {
  // Only the user dragging the window counts. Moves made by the app (e.g. nudging the editor up so
  // it fits on screen) must not change where the widget goes back to.
  if (applyingBounds || !mainWindow || mainWindow.isDestroyed() || currentMode === 'dashboard') return;
  const bounds = mainWindow.getBounds();
  setCompactPosition(currentMode === 'pill' ? logoPosition(bounds) : { x: bounds.x, y: bounds.y });
}

/* ---------- window modes ---------- */

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

/** Moves/resizes the window without it counting as a user move. */
function applyBounds(bounds) {
  applyingBounds = true;
  try {
    // Windows resizes non-resizable windows fine, and toggling resizable there adds rounding
    // errors at fractional display scaling (e.g. 125%). Other platforms need the toggle.
    const toggle = process.platform !== 'win32' && !mainWindow.isResizable();
    if (toggle) mainWindow.setResizable(true);
    mainWindow.setBounds(bounds);
    if (toggle) mainWindow.setResizable(false);
  } finally {
    applyingBounds = false;
  }
}

/** Sizes the widget window for its current state, keeping the logo where the user put it. */
function layoutWidget() {
  const anchor = compactPosition ?? logoPosition(mainWindow.getBounds());
  const { workArea } = screen.getDisplayMatching({ ...anchor, width: LOGO_SIZE, height: LOGO_SIZE });
  const x = clamp(anchor.x, workArea.x, workArea.x + workArea.width - LOGO_SIZE);
  const y = clamp(anchor.y, workArea.y, workArea.y + workArea.height - LOGO_SIZE);
  const width = widget.open || widget.toast ? WIDGET_BAR_WIDTH : LOGO_SIZE;
  const height = widget.toast ? LOGO_SIZE + WIDGET_TOAST_SPACE : LOGO_SIZE;
  widget.side = x + width <= workArea.x + workArea.width ? 'right' : 'left';
  widget.placement = y + height <= workArea.y + workArea.height ? 'below' : 'above';
  applyBounds({
    x: widget.side === 'right' ? x : x + LOGO_SIZE - width,
    y: widget.placement === 'below' ? y : y + LOGO_SIZE - height,
    width,
    height,
  });
  return { side: widget.side, placement: widget.placement };
}

/** The UI says whether the feature bar and/or a message are showing. */
function setWidgetState(state) {
  if (!mainWindow || mainWindow.isDestroyed() || currentMode !== 'pill') return null;
  widget.open = Boolean(state?.open);
  widget.toast = Boolean(state?.toast);
  return layoutWidget();
}

/** Dragging by the logo. The UI only reports the phase; positions come from the system cursor. */
function dragWidget(phase) {
  if (!mainWindow || mainWindow.isDestroyed() || currentMode !== 'pill') return null;
  const cursor = screen.getCursorScreenPoint();
  if (phase === 'start') {
    widgetDrag = { cursor, logo: logoPosition(mainWindow.getBounds()) };
    return null;
  }
  if (!widgetDrag) return null;
  setCompactPosition({
    x: widgetDrag.logo.x + cursor.x - widgetDrag.cursor.x,
    y: widgetDrag.logo.y + cursor.y - widgetDrag.cursor.y,
  });
  const layout = layoutWidget();
  if (phase === 'end') {
    widgetDrag = null;
    setCompactPosition(logoPosition(mainWindow.getBounds())); // keep the on-screen position
  }
  return layout;
}

function setWindowMode(mode) {
  const config = windowModes[mode];
  if (!config || !mainWindow || mainWindow.isDestroyed()) return false;
  const previousMode = currentMode;
  // Every visit to the widget starts as just the logo; the UI then says if more should show.
  if (mode !== 'pill' || previousMode !== 'pill') widget = { ...CLOSED_WIDGET };
  const current = mainWindow.getBounds();
  const { workArea } = screen.getDisplayMatching(current);
  const width = Math.min(config.width, workArea.width);
  const height = Math.min(config.height, workArea.height);

  let { x, y } = current;
  if (mode === 'dashboard') {
    if (previousMode !== 'dashboard') {
      x = workArea.x + Math.round((workArea.width - width) / 2);
      y = workArea.y + Math.round((workArea.height - height) / 2);
    }
  } else if (compactPosition) {
    // Every compact window (widget, editor, to-do, ...) opens from where the user put the widget,
    // so closing a panel that had to be nudged to fit on screen puts the widget back in its spot.
    ({ x, y } = compactPosition);
  }

  // Keep the whole window visible, e.g. when the widget sits at the bottom edge and a panel opens.
  x = clamp(x, workArea.x, workArea.x + workArea.width - width);
  y = clamp(y, workArea.y, workArea.y + workArea.height - height);

  currentMode = mode;
  if (config.resizable) mainWindow.setResizable(true);
  if (mode === 'pill') layoutWidget();
  else applyBounds({ x, y, width, height });
  if (!config.resizable) mainWindow.setResizable(false);
  mainWindow.setAlwaysOnTop(config.alwaysOnTop);
  return true;
}

function showWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

/** Shows the widget without taking keyboard focus away from the app the user is working in. */
function showWindowInactive() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.showInactive();
}

/** Runs a tray/shortcut action: bring the window up, then tell the UI what to open. */
function runAction(action, { focus = true } = {}) {
  if (action === 'toggle-widget') {
    if (mainWindow?.isVisible() && !mainWindow.isMinimized()) mainWindow.hide();
    else showWindow();
    return;
  }
  if (focus) showWindow();
  else showWindowInactive();
  sendToRenderer('tray:action', action);
}

function sendToRenderer(channel, payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send(channel, payload);
}

/** Same restrictions for every window: it never opens new windows or leaves its own page. */
function lockDownNavigation(window) {
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => {
    if (url !== window.webContents.getURL()) event.preventDefault();
  });
}

function loadRenderer(window, hash) {
  if (isDev) {
    window.loadURL(hash ? `${DEV_SERVER_URL}#${hash}` : DEV_SERVER_URL);
  } else {
    window.loadFile(path.join(__dirname, '..', 'dist', 'index.html'), hash ? { hash } : undefined);
  }
}

/* ---------- reminders ---------- */

function openReminderAlert() {
  showReminderAlert({
    preload: path.join(__dirname, 'preload.cjs'),
    icon: path.join(ASSETS_DIR, 'icon.png'),
    load: (window) => {
      lockDownNavigation(window);
      loadRenderer(window, REMINDER_ALERT_HASH);
    },
  });
}

/** Tells every window to reload its reminders. */
function broadcastReminders() {
  sendToRenderer('reminders:changed');
  getReminderAlertWindow()?.webContents.send('reminders:changed');
}

function onRemindersDue() {
  openReminderAlert();
  broadcastReminders();
}

/** Call after any change made by the user: re-arms the timer and refreshes the windows. */
function afterReminderChange() {
  reminderScheduler.check();
  if (reminders.listDue().length === 0) closeReminderAlert();
  broadcastReminders();
}

function createMainWindow() {
  const state = readWindowState();
  if (Number.isFinite(state.x)) compactPosition = { x: state.x, y: state.y };
  currentMode = 'pill';
  widget = { ...CLOSED_WIDGET };

  mainWindow = new BrowserWindow({
    width: windowModes.pill.width,
    height: windowModes.pill.height,
    x: state.x,
    y: state.y,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    resizable: false,
    fullscreenable: false,
    maximizable: false,
    skipTaskbar: false,
    icon: path.join(ASSETS_DIR, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
    },
  });

  if (!compactPosition) {
    const [x, y] = mainWindow.getPosition();
    compactPosition = { x, y };
  }
  // A widget saved beyond a screen edge (e.g. after a resolution change) must still be fully visible.
  setWindowMode('pill');

  mainWindow.once('ready-to-show', () => {
    if (startHidden) {
      startHidden = false; // only the very first window starts hidden
      return;
    }
    mainWindow?.show();
  });

  lockDownNavigation(mainWindow);
  loadRenderer(mainWindow);

  mainWindow.on('move', rememberCompactPosition);
  mainWindow.on('close', (event) => {
    writeWindowState();
    // Alt+F4 / taskbar close would destroy the only window and leave the tray pointing at nothing.
    if (!isQuitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

/* ---------- settings ---------- */

function readSettings() {
  return {
    launchAtLogin: isLaunchAtLoginEnabled(),
    shortcutsEnabled: getSetting('shortcutsEnabled'),
    syncRecordings: getSetting('syncRecordings'),
  };
}

/** Used by both the tray menu and the Settings window, so the two stay in step. */
function applySetting(key, value) {
  const enabled = Boolean(value);
  if (key === 'launchAtLogin') {
    setLaunchAtLogin(enabled);
  } else if (key === 'shortcutsEnabled') {
    setSetting(key, enabled);
    registerShortcuts();
  } else if (key === 'syncRecordings') {
    setSetting(key, enabled);
    syncService.scheduleSync();
  } else {
    throw new Error('Unknown setting');
  }
  refreshTrayMenu();
  sendToRenderer('settings:changed');
  return readSettings();
}

/* ---------- tray ---------- */


function shortcutFor(action) {
  if (!getSetting('shortcutsEnabled')) return undefined;
  const shortcut = SHORTCUTS.find((item) => item.action === action);
  return shortcut && !failedShortcuts.includes(shortcut.accelerator) ? shortcut.accelerator : undefined;
}

function buildTrayMenu() {
  // `registerAccelerator: false`: the menu only *displays* the shortcut; globalShortcut handles it.
  const item = (label, action, options = {}) => ({
    label,
    accelerator: shortcutFor(action),
    registerAccelerator: false,
    click: () => runAction(action, options),
  });

  return Menu.buildFromTemplate([
    { label: 'Open Dashboard', click: () => runAction('open-dashboard') },
    { type: 'separator' },
    item('New Text Note', 'open-text'),
    item('Start / Stop Recording', 'toggle-recording', { focus: false }),
    { label: 'Voice Recorder…', click: () => runAction('open-voice') },
    item("Today's To-do List", 'open-todo'),
    item('Notes && Recordings', 'open-library'),
    item('Reminders', 'open-reminders'),
    { type: 'separator' },
    item('Show / Hide Widget', 'toggle-widget'),
    { type: 'separator' },
    {
      label: process.platform === 'darwin' ? 'Open at Login' : 'Start with Windows',
      type: 'checkbox',
      checked: isLaunchAtLoginEnabled(),
      click: (menuItem) => applySetting('launchAtLogin', menuItem.checked),
    },
    {
      label: 'Keyboard Shortcuts',
      type: 'checkbox',
      checked: getSetting('shortcutsEnabled'),
      click: (menuItem) => applySetting('shortcutsEnabled', menuItem.checked),
    },
    { label: 'Settings…', click: () => runAction('open-settings') },
    { type: 'separator' },
    { label: 'Exit Application', click: () => app.quit() },
  ]);
}

function refreshTrayMenu() {
  tray?.setContextMenu(buildTrayMenu());
}

function createTray() {
  // tray.png is picked for normal displays, tray@2x.png automatically for high-DPI ones.
  tray = new Tray(nativeImage.createFromPath(path.join(ASSETS_DIR, 'tray.png')));
  tray.setToolTip('QuickCapture');
  refreshTrayMenu();
  // Just bring the window back; don't throw away whatever the user was doing in it.
  tray.on('click', showWindow);
}

/* ---------- global shortcuts ---------- */

function registerShortcuts() {
  globalShortcut.unregisterAll();
  failedShortcuts = [];
  if (!getSetting('shortcutsEnabled')) return;

  for (const { action, accelerator, focus } of SHORTCUTS) {
    let registered = false;
    try {
      registered = globalShortcut.register(accelerator, () => runAction(action, { focus: focus !== false }));
    } catch (error) {
      console.error(`Could not register ${accelerator}`, error);
    }
    if (!registered) failedShortcuts.push(accelerator);
  }

  if (failedShortcuts.length > 0) {
    // Usually means another app already owns the combination.
    const list = failedShortcuts.map(displayAccelerator).join(', ');
    console.warn(`Shortcuts already in use by another app: ${list}`);
    if (process.platform === 'win32' && tray) {
      tray.displayBalloon({
        title: 'QuickCapture',
        content: `These shortcuts are used by another app and were skipped: ${list}`,
      });
    }
  }
}

function displayAccelerator(accelerator) {
  return accelerator.replace('CommandOrControl', process.platform === 'darwin' ? 'Cmd' : 'Ctrl');
}

/* ---------- IPC ---------- */

function parseId(value) {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw new Error('Invalid id');
  return id;
}

function optionalString(value, maxLength, field) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(`Invalid ${field}`);
  if (value.length > maxLength) throw new Error(`${field} is too long`);
  return value;
}

function parseDay(value) {
  if (typeof value !== 'string' || !DAY_PATTERN.test(value)) throw new Error('Invalid day');
  return value;
}

function parseTodoText(value) {
  if (typeof value !== 'string') throw new Error('Invalid task');
  const text = value.trim();
  if (!text) throw new Error('Task is empty');
  if (text.length > MAX_TODO_LENGTH) throw new Error('Task is too long');
  return text;
}

function parseReminderText(value) {
  if (typeof value !== 'string') throw new Error('Invalid reminder');
  const text = value.trim();
  if (!text) throw new Error('Reminder is empty');
  if (text.length > MAX_TODO_LENGTH) throw new Error('Reminder is too long');
  return text;
}

/** Accepts a date-time string in the future and returns it as a UTC ISO string. */
function parseReminderTime(value) {
  const time = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(time)) throw new Error('Invalid date or time');
  if (time <= Date.now()) throw new Error('Pick a time in the future');
  return new Date(time).toISOString();
}

function toBuffer(data) {
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

/** Like ipcMain.handle, for actions that change data: they are sent to Google Drive soon after. */
function handleChange(channel, handler) {
  ipcMain.handle(channel, async (...args) => {
    const result = await handler(...args);
    syncService.scheduleSync();
    return result;
  });
}

function registerIpcHandlers() {
  ipcMain.handle('settings:get', readSettings);
  ipcMain.handle('settings:set', (_event, key, value) => applySetting(key, value));

  /* Google sync */
  ipcMain.handle('sync:status', () => syncService.getStatus());
  ipcMain.handle('sync:sign-in', async () => {
    const result = await syncService.signIn();
    showWindow(); // come back from the browser
    return result;
  });
  ipcMain.handle('sync:cancel-sign-in', () => syncService.cancelSignIn());
  ipcMain.handle('sync:sign-out', () => syncService.signOut());
  ipcMain.handle('sync:now', () => syncService.syncNow());
  ipcMain.handle('sync:list-backups', () => syncService.listBackups());
  ipcMain.handle('sync:restore', (_event, backupId) => {
    if (typeof backupId !== 'string' || !backupId) throw new Error('Invalid backup');
    return syncService.restore(backupId);
  });

  ipcMain.handle('app:set-mode', (_event, mode) => ({ ok: setWindowMode(mode) }));

  // Active shortcuts, for showing them in tooltips: { [action]: 'Ctrl+Alt+N' }
  ipcMain.handle('app:get-shortcuts', () =>
    Object.fromEntries(
      SHORTCUTS.filter(({ action }) => shortcutFor(action)).map(({ action, accelerator }) => [action, displayAccelerator(accelerator)])
    )
  );

  ipcMain.handle('app:hide-widget', () => {
    mainWindow?.hide();
    return { ok: true };
  });

  ipcMain.handle('app:set-widget', (_event, state) => setWidgetState(state));
  ipcMain.handle('app:drag-widget', (_event, phase) => dragWidget(phase));

  // Minimize to the taskbar (restored from the taskbar or by clicking the tray icon).
  ipcMain.handle('app:minimize', () => {
    mainWindow?.minimize();
    return { ok: true };
  });

  // Open File Explorer with a recording selected.
  ipcMain.handle('files:show-in-folder', async (_event, relativePath) => {
    const absolutePath = audio.resolveRecordingPath(relativePath);
    if (!absolutePath) return { ok: false, error: 'Invalid file' };
    try {
      await fs.promises.access(absolutePath);
    } catch {
      return { ok: false, error: 'Recording file not found' };
    }
    shell.showItemInFolder(absolutePath);
    return { ok: true };
  });

  // Open the recordings folder (created if no recording has been saved yet).
  ipcMain.handle('files:open-recordings-folder', async () => {
    const folder = audio.getRecordingsDir();
    await fs.promises.mkdir(folder, { recursive: true });
    const error = await shell.openPath(folder);
    return error ? { ok: false, error } : { ok: true };
  });

  // Open the folder that holds the database and the recordings.
  ipcMain.handle('files:open-data-folder', async () => {
    const error = await shell.openPath(app.getPath('userData'));
    return error ? { ok: false, error } : { ok: true };
  });

  ipcMain.handle('notes:list', (_event, filters) => {
    const search = typeof filters?.search === 'string' ? filters.search.slice(0, MAX_SEARCH_LENGTH) : undefined;
    return notes.listNotes({ search, note_type: filters?.note_type });
  });

  // Only text notes can be created directly; audio notes are created by audio:save with a path we generated.
  handleChange('notes:create', (_event, payload) => {
    if (payload?.note_type !== 'text') throw new Error('Invalid note type');
    return notes.createNote({
      note_type: 'text',
      title: optionalString(payload.title, MAX_TITLE_LENGTH, 'title'),
      content: optionalString(payload.content, MAX_CONTENT_LENGTH, 'content'),
      is_favorite: Boolean(payload.is_favorite),
    });
  });

  handleChange('notes:update', (_event, id, payload, base) => {
    const updates = {
      title: optionalString(payload?.title, MAX_TITLE_LENGTH, 'title'),
      content: payload?.content === null ? null : optionalString(payload?.content, MAX_CONTENT_LENGTH, 'content'),
      is_favorite: payload?.is_favorite === undefined ? undefined : Boolean(payload.is_favorite),
    };
    const original = base
      ? {
          title: optionalString(base.title, MAX_TITLE_LENGTH, 'title') ?? '',
          content: optionalString(base.content, MAX_CONTENT_LENGTH, 'content') ?? '',
        }
      : undefined;
    return notes.updateNote(parseId(id), updates, original);
  });

  handleChange('notes:delete', async (_event, id) => {
    const deleted = notes.deleteNote(parseId(id));
    // Previously the recording stayed on disk forever after its note was deleted.
    if (deleted?.file_path) {
      await audio.deleteRecording(deleted.file_path).catch((error) => console.error('Failed to delete recording', error));
    }
    return deleted;
  });

  /* daily to-do lists */
  ipcMain.handle('todos:list', (_event, day) => todos.listTodos(parseDay(day)));
  handleChange('todos:create', (_event, day, text) => todos.createTodo(parseDay(day), parseTodoText(text)));
  handleChange('todos:update', (_event, id, patch) =>
    todos.updateTodo(parseId(id), {
      text: patch?.text === undefined ? undefined : parseTodoText(patch.text),
      done: patch?.done === undefined ? undefined : Boolean(patch.done),
    })
  );
  handleChange('todos:delete', (_event, id) => todos.deleteTodo(parseId(id)));
  handleChange('todos:clear-done', (_event, day) => todos.clearDone(parseDay(day)));
  ipcMain.handle('todos:open-before', (_event, day) => todos.countOpenBefore(parseDay(day)));
  handleChange('todos:carry-over', (_event, day) => todos.carryOver(parseDay(day)));

  /* reminders */
  ipcMain.handle('reminders:list', () => reminders.listReminders());
  ipcMain.handle('reminders:due', () => reminders.listDue());
  handleChange('reminders:create', (_event, text, remindAt) => {
    const created = reminders.createReminder(parseReminderText(text), parseReminderTime(remindAt));
    afterReminderChange();
    return created;
  });
  handleChange('reminders:update', (_event, id, patch) => {
    const updated = reminders.updateReminder(parseId(id), {
      text: patch?.text === undefined ? undefined : parseReminderText(patch.text),
      remindAt: patch?.remindAt === undefined ? undefined : parseReminderTime(patch.remindAt),
      done: patch?.done === undefined ? undefined : Boolean(patch.done),
    });
    afterReminderChange();
    return updated;
  });
  handleChange('reminders:delete', (_event, id) => {
    const deleted = reminders.deleteReminder(parseId(id));
    afterReminderChange();
    return deleted;
  });

  handleChange('audio:save', async (_event, data, title, durationSeconds) => {
    const buffer = toBuffer(data);
    if (!buffer || buffer.length === 0) throw new Error('Invalid audio payload');
    if (buffer.length > MAX_AUDIO_BYTES) throw new Error('Recording is too large');
    const safeTitle = optionalString(title, MAX_TITLE_LENGTH, 'title');

    const saved = await audio.saveAudioBuffer(buffer);
    try {
      return notes.createNote({
        title: safeTitle?.trim() || 'Voice Note',
        note_type: 'audio',
        file_path: saved.relativePath,
        duration_seconds: Number.isFinite(durationSeconds) ? durationSeconds : 0,
        content: null,
      });
    } catch (error) {
      await audio.deleteRecording(saved.relativePath).catch(() => {});
      throw error;
    }
  });
}

function registerAudioProtocol() {
  protocol.handle(AUDIO_SCHEME, async (request) => {
    const { pathname } = new URL(request.url);
    const absolutePath = audio.resolveRecordingPath(decodeURIComponent(pathname));
    if (!absolutePath) return new Response('Forbidden', { status: 403 });
    try {
      await fs.promises.access(absolutePath);
    } catch {
      return new Response('Not found', { status: 404 });
    }
    return net.fetch(pathToFileURL(absolutePath).toString());
  });
}

/* ---------- lifecycle ---------- */

// Development only: a separate data folder, e.g. to run a second "PC" when testing sync.
if (!app.isPackaged && process.env.QC_USER_DATA) app.setPath('userData', path.resolve(process.env.QC_USER_DATA));

if (process.platform === 'win32') app.setAppUserModelId(APP_USER_MODEL_ID);

if (!app.requestSingleInstanceLock()) {
  // A second copy would add a second tray icon and a second writer to the same database.
  app.quit();
} else {
  app.on('second-instance', showWindow);

  app.whenReady().then(() => {
    runMigrations();
    registerAudioProtocol();
    registerIpcHandlers();

    // Only the microphone is needed; deny every other permission request.
    session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback, details) => {
      callback(permission === 'media' && (details.mediaTypes ?? []).every((type) => type === 'audio'));
    });

    createMainWindow();
    createTray();
    registerShortcuts();
    refreshTrayMenu(); // reflect any shortcut that could not be registered
    reminderScheduler.start(onRemindersDue); // also raises reminders missed while the app was closed
    syncService.start({
      getWindow: () => mainWindow ?? undefined,
      onStatus: (status) => sendToRenderer('sync:status-changed', status),
      onDataChanged: () => {
        afterReminderChange();
        sendToRenderer('data:changed');
      },
    });

    app.on('activate', showWindow);
  });

  app.on('before-quit', () => {
    isQuitting = true;
    writeWindowState();
  });

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    tray?.destroy();
    reminderScheduler.stop();
    syncService.stop();
    closeDb();
  });
}
