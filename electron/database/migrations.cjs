const { getDb } = require('./connection.cjs');

// Each entry runs once, in order. The index of the last applied migration + 1
// is stored in SQLite's `user_version`. Never edit an existing entry; append.
const MIGRATIONS = [
  // 1: initial schema (IF NOT EXISTS so databases created before versioning upgrade cleanly)
  `
    CREATE TABLE IF NOT EXISTS notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL DEFAULT '',
      content TEXT,
      note_type TEXT NOT NULL CHECK(note_type IN ('text', 'audio')),
      file_path TEXT,
      duration_seconds INTEGER,
      is_favorite INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `,
  // 2: indexes that match the list query (ORDER BY created_at DESC, id DESC, optionally filtered by type)
  `
    DROP INDEX IF EXISTS idx_notes_created_at;
    DROP INDEX IF EXISTS idx_notes_type;
    CREATE INDEX IF NOT EXISTS idx_notes_created ON notes(created_at, id);
    CREATE INDEX IF NOT EXISTS idx_notes_type_created ON notes(note_type, created_at, id);
  `,
  // 3: daily to-do lists. `day` is the local calendar day, 'YYYY-MM-DD' (sorts correctly as text).
  `
    CREATE TABLE IF NOT EXISTS todos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      day TEXT NOT NULL,
      text TEXT NOT NULL,
      done INTEGER NOT NULL DEFAULT 0,
      position INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_todos_day ON todos(day, done, position);
  `,
  // 4: reminders. Times are UTC ISO strings (sort correctly as text). `fired_at` is set once the
  // alert has been shown; `done_at` once the user has dealt with it.
  `
    CREATE TABLE IF NOT EXISTS reminders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      text TEXT NOT NULL,
      remind_at TEXT NOT NULL,
      fired_at TEXT,
      done_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_reminders_open ON reminders(done_at, remind_at);
  `,
  // 5: sync between computers. `uid` identifies a record on every PC (integer ids differ per PC).
  // Tombstones remember deletions, so another PC can't bring a deleted record back. Triggers keep
  // both up to date whichever query inserts or deletes.
  `
    ALTER TABLE notes ADD COLUMN uid TEXT;
    ALTER TABLE notes ADD COLUMN synced_updated_at TEXT; -- the version last shared with Google Drive
    ALTER TABLE todos ADD COLUMN uid TEXT;
    ALTER TABLE reminders ADD COLUMN uid TEXT;

    UPDATE notes SET uid = lower(hex(randomblob(16)));
    UPDATE todos SET uid = lower(hex(randomblob(16)));
    UPDATE reminders SET uid = lower(hex(randomblob(16)));

    CREATE UNIQUE INDEX idx_notes_uid ON notes(uid);
    CREATE UNIQUE INDEX idx_todos_uid ON todos(uid);
    CREATE UNIQUE INDEX idx_reminders_uid ON reminders(uid);

    CREATE TABLE tombstones (
      uid TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      file_path TEXT,
      deleted_at TEXT NOT NULL
    );
    CREATE TABLE sync_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

    CREATE TRIGGER notes_uid AFTER INSERT ON notes WHEN NEW.uid IS NULL BEGIN
      UPDATE notes SET uid = lower(hex(randomblob(16))) WHERE id = NEW.id;
    END;
    CREATE TRIGGER todos_uid AFTER INSERT ON todos WHEN NEW.uid IS NULL BEGIN
      UPDATE todos SET uid = lower(hex(randomblob(16))) WHERE id = NEW.id;
    END;
    CREATE TRIGGER reminders_uid AFTER INSERT ON reminders WHEN NEW.uid IS NULL BEGIN
      UPDATE reminders SET uid = lower(hex(randomblob(16))) WHERE id = NEW.id;
    END;

    CREATE TRIGGER notes_tombstone AFTER DELETE ON notes WHEN OLD.uid IS NOT NULL BEGIN
      INSERT OR REPLACE INTO tombstones (uid, kind, file_path, deleted_at)
      VALUES (OLD.uid, 'notes', OLD.file_path, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
    END;
    CREATE TRIGGER todos_tombstone AFTER DELETE ON todos WHEN OLD.uid IS NOT NULL BEGIN
      INSERT OR REPLACE INTO tombstones (uid, kind, deleted_at)
      VALUES (OLD.uid, 'todos', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
    END;
    CREATE TRIGGER reminders_tombstone AFTER DELETE ON reminders WHEN OLD.uid IS NOT NULL BEGIN
      INSERT OR REPLACE INTO tombstones (uid, kind, deleted_at)
      VALUES (OLD.uid, 'reminders', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
    END;
  `,
];

function runMigrations(db = getDb()) {
  const currentVersion = db.pragma('user_version', { simple: true });

  for (let version = currentVersion; version < MIGRATIONS.length; version += 1) {
    db.transaction(() => {
      db.exec(MIGRATIONS[version]);
      db.pragma(`user_version = ${version + 1}`);
    })();
  }
}

module.exports = { runMigrations };
