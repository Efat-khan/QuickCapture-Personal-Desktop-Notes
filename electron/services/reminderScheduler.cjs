const { powerMonitor } = require('electron');
const reminders = require('../database/reminderRepository.cjs');

// Never sleep longer than this: a single long timer drifts when the PC sleeps or its clock changes.
const MAX_WAIT_MS = 30_000;
const MIN_WAIT_MS = 250;

let timer = null;
let onDue = null;

function schedule(wait) {
  clearTimeout(timer);
  timer = setTimeout(check, Math.min(Math.max(wait, MIN_WAIT_MS), MAX_WAIT_MS));
}

/** Raises everything that is due, then sets the timer for the next one. */
function check() {
  if (!onDue) return;
  try {
    const due = reminders.claimDue();
    if (due.length > 0) onDue(due);
    const next = reminders.nextPendingTime();
    schedule(next ? Date.parse(next) - Date.now() : MAX_WAIT_MS);
  } catch (error) {
    console.error('Reminder check failed', error);
    schedule(MAX_WAIT_MS);
  }
}

/**
 * Calls `callback(reminders)` whenever reminders become due, including any that were missed while
 * the app was closed. Call `check()` after reminders change.
 */
function start(callback) {
  onDue = callback;
  powerMonitor.on('resume', check);
  powerMonitor.on('unlock-screen', check);
  check();
}

function stop() {
  onDue = null;
  clearTimeout(timer);
  powerMonitor.removeListener('resume', check);
  powerMonitor.removeListener('unlock-screen', check);
}

module.exports = { start, stop, check };
