// The pop-up that announces due reminders. It is its own window so that an alert never replaces
// whatever the user is doing in the main one (typing a note, recording...).
const { BrowserWindow, screen } = require('electron');

const SIZE = { width: 380, height: 360 };
const MARGIN = 16;

let alertWindow = null;

function bottomRightOfActiveDisplay() {
  // The display with the mouse pointer is where the user is most likely looking.
  const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  return {
    x: workArea.x + workArea.width - SIZE.width - MARGIN,
    y: workArea.y + workArea.height - SIZE.height - MARGIN,
  };
}

/** Brings the alert up without taking keyboard focus, so typing elsewhere can't dismiss it. */
function reveal() {
  if (!alertWindow || alertWindow.isDestroyed()) return;
  alertWindow.showInactive();
  alertWindow.moveTop();
}

/** `load(window)` loads the alert page; `options` are the shared window settings from main. */
function showReminderAlert({ load, preload, icon }) {
  if (alertWindow && !alertWindow.isDestroyed()) {
    reveal();
    return alertWindow;
  }

  alertWindow = new BrowserWindow({
    ...SIZE,
    ...bottomRightOfActiveDisplay(),
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    resizable: false,
    fullscreenable: false,
    maximizable: false,
    minimizable: false,
    title: 'QuickCapture reminder',
    icon,
    webPreferences: {
      preload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Lets the chime play although the user hasn't clicked in this window yet.
      autoplayPolicy: 'no-user-gesture-required',
    },
  });

  alertWindow.once('ready-to-show', reveal);
  alertWindow.on('closed', () => {
    alertWindow = null;
  });
  load(alertWindow);
  return alertWindow;
}

function getReminderAlertWindow() {
  return alertWindow && !alertWindow.isDestroyed() ? alertWindow : null;
}

function closeReminderAlert() {
  getReminderAlertWindow()?.close();
}

module.exports = { showReminderAlert, getReminderAlertWindow, closeReminderAlert };
