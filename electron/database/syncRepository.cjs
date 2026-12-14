// Reading and writing the database for sync. `db` is passed in so tests can use their own.
const {
  SNAPSHOT_FORMAT,
  KINDS,
  FIELDS,
  toRecord,
  deletionWins,
  remoteWins,
  isNoteConflict,
  conflictCopy,
} = require('../services/sync/merge.cjs');

// Table and column names below come only from the constants in merge.cjs, never from downloaded data.
const columns = (kind) => ['uid', ...Object.keys(FIELDS[kind])];

function findRow(db, kind, uid) {
  return db.prepare(`SELECT * FROM ${kind} WHERE uid = ?`).get(uid);
}

function findTombstone(db, uid) {
  return db.prepare('SELECT * FROM tombstones WHERE uid = ?').get(uid);
}

function saveTombstone(db, tombstone) {
  db.prepare(
    'INSERT OR REPLACE INTO tombstones (uid, kind, file_path, deleted_at) VALUES (@uid, @kind, @file_path, @deleted_at)'
  ).run(tombstone);
}

function insertRecord(db, kind, record, lastSynced = null) {
  const names = columns(kind);
  const values = { ...record };
  if (kind === 'notes') {
    names.push('synced_updated_at');
    values.synced_updated_at = lastSynced;
  }
  db.prepare(`INSERT INTO ${kind} (${names.join(', ')}) VALUES (${names.map((name) => `@${name}`).join(', ')})`).run(values);
}

function updateRecord(db, kind, record, previous) {
  const changes = Object.keys(FIELDS[kind]).map((name) => `${name} = @${name}`);
  if (kind === 'notes') changes.push('synced_updated_at = @updated_at');
  // Each PC raises its own alert; a new time means it has to be raised again.
  if (kind === 'reminders' && record.remind_at !== previous.remind_at) changes.push('fired_at = NULL');
  db.prepare(`UPDATE ${kind} SET ${changes.join(', ')} WHERE uid = @uid`).run(record);
}

/** Everything on this PC, in a fixed order so that unchanged data gives an identical file. */
function exportSnapshot(db) {
  const snapshot = { format: SNAPSHOT_FORMAT };
  for (const kind of KINDS) {
    snapshot[kind] = db
      .prepare(`SELECT * FROM ${kind} ORDER BY uid`)
      .all()
      .map((row) => toRecord(kind, row));
  }
  snapshot.tombstones = db.prepare('SELECT uid, kind, file_path, deleted_at FROM tombstones ORDER BY uid').all();
  return snapshot;
}

function applyDeletion(db, tombstone, result) {
  const row = findRow(db, tombstone.kind, tombstone.uid);
  if (!row) {
    const known = findTombstone(db, tombstone.uid);
    if (!known || tombstone.deleted_at > known.deleted_at) saveTombstone(db, tombstone);
    return;
  }
  if (!deletionWins(tombstone.deleted_at, row.updated_at)) return;
  db.prepare(`DELETE FROM ${tombstone.kind} WHERE uid = ?`).run(tombstone.uid);
  // Replaces the tombstone the delete trigger just wrote, keeping the time of the original deletion.
  saveTombstone(db, { ...tombstone, file_path: row.file_path ?? null });
  if (row.file_path) result.removedFiles.push(row.file_path);
  result.changed += 1;
}

function applyRecord(db, kind, remote, result) {
  const tombstone = findTombstone(db, remote.uid);
  if (tombstone) {
    if (deletionWins(tombstone.deleted_at, remote.updated_at)) return;
    db.prepare('DELETE FROM tombstones WHERE uid = ?').run(remote.uid);
  }

  const row = findRow(db, kind, remote.uid);
  if (!row) {
    insertRecord(db, kind, remote, remote.updated_at);
    result.changed += 1;
    return;
  }

  const local = toRecord(kind, row);
  const wins = remoteWins(local, remote);

  if (kind === 'notes' && isNoteConflict(local, remote, row.synced_updated_at)) {
    const copy = conflictCopy(wins ? local : remote);
    if (!findRow(db, kind, copy.uid) && !findTombstone(db, copy.uid)) {
      insertRecord(db, kind, copy);
      result.changed += 1;
    }
  }

  if (!wins) return;
  updateRecord(db, kind, remote, row);
  result.changed += 1;
}

/** Merges another PC's data (already sanitized) into this one. */
function applySnapshot(db, snapshot) {
  return db.transaction(() => {
    const result = { changed: 0, removedFiles: [] };
    for (const tombstone of snapshot.tombstones) applyDeletion(db, tombstone, result);
    for (const kind of KINDS) {
      for (const record of snapshot[kind]) applyRecord(db, kind, record, result);
    }
    return result;
  })();
}

/** Brings back what is in a backup but no longer on this PC. Existing records are left alone. */
function restoreSnapshot(db, snapshot, now = new Date().toISOString()) {
  return db.transaction(() => {
    let restored = 0;
    for (const kind of KINDS) {
      for (const record of snapshot[kind]) {
        if (findRow(db, kind, record.uid)) continue;
        db.prepare('DELETE FROM tombstones WHERE uid = ?').run(record.uid);
        // Counts as a new edit, so it wins over the deletion still known on other PCs.
        insertRecord(db, kind, { ...record, updated_at: now });
        restored += 1;
      }
    }
    return restored;
  })();
}

/** Records which version of each note other PCs can now see (used to detect conflicts). */
function markSynced(db, notes) {
  const update = db.prepare('UPDATE notes SET synced_updated_at = @updated_at WHERE uid = @uid');
  db.transaction(() => {
    for (const { uid, updated_at } of notes) update.run({ uid, updated_at });
  })();
}

function getMeta(db, key) {
  const row = db.prepare('SELECT value FROM sync_meta WHERE key = ?').get(key);
  return row ? JSON.parse(row.value) : null;
}

function setMeta(db, key, value) {
  db.prepare('INSERT OR REPLACE INTO sync_meta (key, value) VALUES (?, ?)').run(key, JSON.stringify(value));
}

/** Forgets what was exchanged with the previous Google account. The notes themselves stay. */
function resetSyncState(db) {
  db.transaction(() => {
    db.prepare("DELETE FROM sync_meta WHERE key != 'deviceId'").run();
    db.prepare('UPDATE notes SET synced_updated_at = NULL').run();
  })();
}

/** Recordings that existing notes point to. */
function listRecordingPaths(db) {
  return db
    .prepare("SELECT file_path FROM notes WHERE note_type = 'audio' AND file_path IS NOT NULL")
    .all()
    .map((row) => row.file_path);
}

module.exports = {
  exportSnapshot,
  applySnapshot,
  restoreSnapshot,
  markSynced,
  getMeta,
  setMeta,
  resetSyncState,
  listRecordingPaths,
};
