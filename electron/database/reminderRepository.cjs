const { getDb } = require('./connection.cjs');

// Finished reminders kept in the list; older ones stay in the database but aren't loaded.
const DONE_LIMIT = 100;

let statements;

function getStatements() {
  if (statements) return statements;
  const db = getDb();

  statements = {
    listOpen: db.prepare('SELECT * FROM reminders WHERE done_at IS NULL ORDER BY remind_at, id'),
    listDone: db.prepare('SELECT * FROM reminders WHERE done_at IS NOT NULL ORDER BY done_at DESC, id DESC LIMIT ?'),
    listDue: db.prepare('SELECT * FROM reminders WHERE done_at IS NULL AND remind_at <= ? ORDER BY remind_at, id'),
    // Marks and returns in one statement, so a reminder can never be raised twice.
    claimDue: db.prepare(`
      UPDATE reminders SET fired_at = @now
      WHERE done_at IS NULL AND fired_at IS NULL AND remind_at <= @now
      RETURNING *
    `),
    nextPending: db.prepare('SELECT MIN(remind_at) AS remind_at FROM reminders WHERE done_at IS NULL AND fired_at IS NULL'),
    insert: db.prepare(`
      INSERT INTO reminders (text, remind_at, created_at, updated_at)
      VALUES (@text, @remindAt, @now, @now)
      RETURNING *
    `),
    // A new time re-arms the reminder: it becomes open again and will alert when that time comes.
    update: db.prepare(`
      UPDATE reminders
      SET text = COALESCE(@text, text),
          remind_at = COALESCE(@remindAt, remind_at),
          fired_at = CASE WHEN @remindAt IS NULL THEN fired_at ELSE NULL END,
          done_at = CASE
            WHEN @done = 1 THEN COALESCE(done_at, @now)
            WHEN @done = 0 OR @remindAt IS NOT NULL THEN NULL
            ELSE done_at
          END,
          updated_at = @now
      WHERE id = @id
      RETURNING *
    `),
    remove: db.prepare('DELETE FROM reminders WHERE id = ? RETURNING *'),
  };
  return statements;
}

/** Open reminders (soonest first) followed by finished ones (most recently finished first). */
function listReminders() {
  const s = getStatements();
  return [...s.listOpen.all(), ...s.listDone.all(DONE_LIMIT)];
}

/** Reminders whose time has come and that the user hasn't marked as done. */
function listDue(now = new Date().toISOString()) {
  return getStatements().listDue.all(now);
}

/** Returns the reminders that have just become due and records that they were raised. */
function claimDue(now = new Date().toISOString()) {
  return getStatements().claimDue.all({ now });
}

/** Time of the next reminder still waiting to be raised, or null. */
function nextPendingTime() {
  return getStatements().nextPending.get().remind_at;
}

function createReminder(text, remindAt) {
  return getStatements().insert.get({ text, remindAt, now: new Date().toISOString() });
}

function updateReminder(id, { text, remindAt, done }) {
  return (
    getStatements().update.get({
      id,
      text: text ?? null,
      remindAt: remindAt ?? null,
      done: done === undefined ? null : done ? 1 : 0,
      now: new Date().toISOString(),
    }) ?? null
  );
}

function deleteReminder(id) {
  return getStatements().remove.get(id) ?? null;
}

module.exports = { listReminders, listDue, claimDue, nextPendingTime, createReminder, updateReminder, deleteReminder };
