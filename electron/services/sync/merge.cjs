// The rules of sync, with no database or network: what is valid, who wins, and when to keep a copy.
const crypto = require('node:crypto');
const { MAX_TITLE_LENGTH, MAX_CONTENT_LENGTH, MAX_TODO_LENGTH } = require('../../limits.cjs');

/** Version of the files written to Drive. Raise it if an older app can no longer read them. */
const SNAPSHOT_FORMAT = 1;
const CONFLICT_SUFFIX = ' (conflict copy)';

const UID = /^[0-9a-z-]{8,64}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const RECORDING_PATH = /^recordings\/\d{4}\/\d{2}\/[\w.-]+\.webm$/;

/** Older versions stored recording paths with backslashes; every PC must see the same form. */
function normalizeRecordingPath(value) {
  return typeof value === 'string' ? value.replace(/\\/g, '/').replace(/^\/+/, '') : null;
}

const isString = (value, max) => typeof value === 'string' && value.length <= max;
const isTime = (value) => typeof value === 'string' && TIMESTAMP.test(value);
const isOptionalTime = (value) => value === null || isTime(value);
const isFlag = (value) => value === 0 || value === 1;

// For each record type, the synced columns and the test each value has to pass.
const FIELDS = {
  notes: {
    title: (v) => isString(v, MAX_TITLE_LENGTH),
    content: (v) => v === null || isString(v, MAX_CONTENT_LENGTH),
    note_type: (v) => v === 'text' || v === 'audio',
    file_path: (v) => v === null || (typeof v === 'string' && RECORDING_PATH.test(v)),
    duration_seconds: (v) => v === null || (Number.isInteger(v) && v >= 0),
    is_favorite: isFlag,
    created_at: isTime,
    updated_at: isTime,
  },
  todos: {
    day: (v) => typeof v === 'string' && DAY.test(v),
    text: (v) => isString(v, MAX_TODO_LENGTH),
    done: isFlag,
    position: Number.isInteger,
    created_at: isTime,
    updated_at: isTime,
    completed_at: isOptionalTime,
  },
  reminders: {
    text: (v) => isString(v, MAX_TODO_LENGTH),
    remind_at: isTime,
    done_at: isOptionalTime,
    created_at: isTime,
    updated_at: isTime,
  },
};

const KINDS = Object.keys(FIELDS);

/** The synced fields of a database row, in a fixed order. */
function toRecord(kind, row) {
  const record = { uid: row.uid };
  for (const field of Object.keys(FIELDS[kind])) record[field] = row[field] ?? null;
  if (kind === 'notes' && record.file_path !== null) record.file_path = normalizeRecordingPath(record.file_path);
  return record;
}

/**
 * Downloaded data is not trusted: keeps only well-formed records.
 * Returns null for a file this version of the app can't read.
 */
function sanitizeSnapshot(data) {
  if (!data || typeof data !== 'object' || data.format !== SNAPSHOT_FORMAT) return null;

  const snapshot = { format: SNAPSHOT_FORMAT, tombstones: [] };
  for (const kind of KINDS) {
    snapshot[kind] = [];
    for (const item of Array.isArray(data[kind]) ? data[kind] : []) {
      if (!item || typeof item.uid !== 'string' || !UID.test(item.uid)) continue;
      const record = toRecord(kind, item);
      if (Object.entries(FIELDS[kind]).every(([field, isValid]) => isValid(record[field]))) snapshot[kind].push(record);
    }
  }
  for (const item of Array.isArray(data.tombstones) ? data.tombstones : []) {
    if (!item || typeof item.uid !== 'string' || !UID.test(item.uid)) continue;
    if (!KINDS.includes(item.kind) || !isTime(item.deleted_at)) continue;
    const filePath = normalizeRecordingPath(item.file_path);
    snapshot.tombstones.push({
      uid: item.uid,
      kind: item.kind,
      file_path: filePath && RECORDING_PATH.test(filePath) ? filePath : null,
      deleted_at: item.deleted_at,
    });
  }
  return snapshot;
}

/** A deletion beats an edit unless the edit happened after it. */
function deletionWins(deletedAt, updatedAt) {
  return deletedAt >= updatedAt;
}

/** The later edit wins. Equal times are settled the same way on every PC. */
function remoteWins(local, remote) {
  if (remote.updated_at !== local.updated_at) return remote.updated_at > local.updated_at;
  return JSON.stringify(remote) > JSON.stringify(local);
}

/** True when a note was edited on two PCs since they last agreed, so one edit would be lost. */
function isNoteConflict(local, remote, lastSynced) {
  return (
    Boolean(lastSynced) &&
    local.updated_at > lastSynced &&
    remote.updated_at > lastSynced &&
    (local.title !== remote.title || local.content !== remote.content)
  );
}

/** The losing edit as a separate note. Its uid depends only on that edit, so every PC makes the same one. */
function conflictCopy(note) {
  const uid = crypto
    .createHash('sha256')
    .update(JSON.stringify([note.uid, note.updated_at, note.title, note.content]))
    .digest('hex')
    .slice(0, 32);
  const title = note.title.slice(0, MAX_TITLE_LENGTH - CONFLICT_SUFFIX.length) + CONFLICT_SUFFIX;
  return { ...note, uid, title };
}

module.exports = {
  SNAPSHOT_FORMAT,
  KINDS,
  FIELDS,
  normalizeRecordingPath,
  toRecord,
  sanitizeSnapshot,
  deletionWins,
  remoteWins,
  isNoteConflict,
  conflictCopy,
};
