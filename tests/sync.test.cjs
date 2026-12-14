// Runs two simulated PCs against an in-memory stand-in for Google Drive.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { runMigrations } = require('../electron/database/migrations.cjs');
const repo = require('../electron/database/syncRepository.cjs');
const { sanitizeSnapshot } = require('../electron/services/sync/merge.cjs');
const { createSyncEngine } = require('../electron/services/sync/engine.cjs');

function fakeDrive() {
  const files = new Map(); // id -> { name, data }
  let nextId = 0;
  const md5 = (data) => crypto.createHash('md5').update(data).digest('hex');
  const save = (id, name, data) => {
    files.set(id, { name, data: Buffer.from(data) });
    return { id, md5: md5(data) };
  };
  return {
    files,
    names: () => [...files.values()].map((file) => file.name).sort(),
    list: async () => [...files].map(([id, file]) => ({ id, name: file.name, md5: md5(file.data) })),
    downloadText: async (id) => files.get(id).data.toString('utf8'),
    createText: async (name, text) => save(`f${(nextId += 1)}`, name, text),
    updateText: async (id, text) => save(id, files.get(id).name, text),
    uploadFile: async (name, source) => save(`f${(nextId += 1)}`, name, fs.readFileSync(source)),
    downloadFile: async (id, target) => {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, files.get(id).data);
    },
    remove: async (id) => void files.delete(id),
  };
}

/** A clock the tests control, so "later" never depends on how fast they run. */
let minute = 0;
const at = (offset) => new Date(Date.UTC(2026, 0, 1, 0, offset)).toISOString();
const tick = () => at((minute += 1));

function createPc(drive, { includeRecordings = true, clock } = {}) {
  const db = new Database(':memory:');
  runMigrations(db);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qc-sync-'));
  const resolveRecordingPath = (filePath) => path.join(root, filePath);
  const engine = createSyncEngine({
    db,
    drive,
    resolveRecordingPath,
    includeRecordings: () => includeRecordings,
    now: clock ?? (() => new Date(at(minute))),
  });

  const addNote = (title, content = '', extra = {}) => {
    const time = tick();
    return db
      .prepare(
        `INSERT INTO notes (title, content, note_type, file_path, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?) RETURNING id`
      )
      .get(title, content, extra.filePath ? 'audio' : 'text', extra.filePath ?? null, time, time).id;
  };
  const editNote = (title, content) =>
    db.prepare('UPDATE notes SET content = ?, updated_at = ? WHERE title = ?').run(content, tick(), title);
  // Deletion times come from a trigger using the real clock; move them onto the test clock.
  const deleteNote = (title) => {
    const { uid } = db.prepare('DELETE FROM notes WHERE title = ? RETURNING uid').get(title);
    db.prepare('UPDATE tombstones SET deleted_at = ? WHERE uid = ?').run(tick(), uid);
  };
  const notes = () => db.prepare('SELECT title, content FROM notes ORDER BY title, content').all();

  return { db, root, engine, addNote, editNote, deleteNote, notes, sync: () => engine.run(), resolveRecordingPath };
}

async function linkedPair() {
  const drive = fakeDrive();
  const a = createPc(drive);
  const b = createPc(drive);
  a.addNote('Shopping', 'milk');
  await a.sync();
  await b.sync();
  return { drive, a, b };
}

test('migration gives existing and new rows a uid', () => {
  const db = new Database(':memory:');
  runMigrations(db);
  db.prepare("INSERT INTO todos (day, text, created_at, updated_at) VALUES ('2026-01-01', 'x', ?, ?)").run(at(0), at(0));
  assert.match(db.prepare('SELECT uid FROM todos').get().uid, /^[0-9a-f]{32}$/);
  db.prepare('DELETE FROM todos').run();
  assert.match(db.prepare('SELECT deleted_at FROM tombstones').get().deleted_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
});

test('notes, to-dos and reminders travel both ways', async () => {
  const { a, b } = await linkedPair();
  assert.deepEqual(b.notes(), [{ title: 'Shopping', content: 'milk' }]);

  const time = tick();
  b.db.prepare("INSERT INTO todos (day, text, created_at, updated_at) VALUES ('2026-01-01', 'call', ?, ?)").run(time, time);
  b.db.prepare("INSERT INTO reminders (text, remind_at, created_at, updated_at) VALUES ('tea', ?, ?, ?)").run(at(900), time, time);
  await b.sync();
  const { changed } = await a.sync();
  assert.equal(changed, 2);
  assert.equal(a.db.prepare('SELECT text FROM todos').get().text, 'call');
  assert.equal(a.db.prepare('SELECT text FROM reminders').get().text, 'tea');
});

test('a rescheduled reminder alerts again, an otherwise edited one does not', async () => {
  const { a, b } = await linkedPair();
  const time = tick();
  a.db.prepare("INSERT INTO reminders (text, remind_at, created_at, updated_at) VALUES ('tea', ?, ?, ?)").run(at(900), time, time);
  await a.sync();
  await b.sync();
  b.db.prepare("UPDATE reminders SET fired_at = 'yes'").run();

  a.db.prepare("UPDATE reminders SET text = 'green tea', updated_at = ?").run(tick());
  await a.sync();
  await b.sync();
  assert.equal(b.db.prepare('SELECT fired_at FROM reminders').get().fired_at, 'yes');

  a.db.prepare('UPDATE reminders SET remind_at = ?, updated_at = ?').run(at(1900), tick());
  await a.sync();
  await b.sync();
  assert.equal(b.db.prepare('SELECT fired_at FROM reminders').get().fired_at, null);
});

test('a deletion reaches the other PC and stays deleted', async () => {
  const { a, b } = await linkedPair();
  a.deleteNote('Shopping');
  await a.sync();
  await b.sync();
  await a.sync();
  assert.deepEqual(a.notes(), []);
  assert.deepEqual(b.notes(), []);
});

test('an edit made after a deletion brings the note back', async () => {
  const { a, b } = await linkedPair();
  a.deleteNote('Shopping');
  b.editNote('Shopping', 'bread');
  await a.sync();
  await b.sync();
  await a.sync();
  assert.deepEqual(a.notes(), [{ title: 'Shopping', content: 'bread' }]);
  assert.deepEqual(b.notes(), a.notes());
});

test('edits on two PCs keep both versions, once', async () => {
  const { a, b } = await linkedPair();
  a.editNote('Shopping', 'eggs');
  b.editNote('Shopping', 'bread');
  await a.sync();
  await b.sync();
  await a.sync();
  await b.sync();
  const expected = [
    { title: 'Shopping', content: 'bread' },
    { title: 'Shopping (conflict copy)', content: 'eggs' },
  ];
  assert.deepEqual(a.notes(), expected);
  assert.deepEqual(b.notes(), expected);
});

test('a normal sequence of edits makes no conflict copy', async () => {
  const { a, b } = await linkedPair();
  for (const content of ['one', 'two', 'three']) {
    a.editNote('Shopping', content);
    await a.sync();
    await b.sync();
  }
  b.editNote('Shopping', 'four');
  await b.sync();
  await a.sync();
  assert.deepEqual(a.notes(), [{ title: 'Shopping', content: 'four' }]);
});

test("an old PC file doesn't undo newer changes", async () => {
  const drive = fakeDrive();
  const a = createPc(drive);
  const b = createPc(drive);
  const c = createPc(drive);
  a.addNote('Shopping', 'milk');
  await a.sync();
  await b.sync();
  await c.sync(); // c is never used again, so its file keeps the old version
  a.editNote('Shopping', 'eggs');
  await a.sync();
  a.db.prepare("DELETE FROM sync_meta WHERE key = 'seen'").run(); // forces every file to be read again
  await a.sync();
  assert.deepEqual(a.notes(), [{ title: 'Shopping', content: 'eggs' }]);
});

test('nothing is uploaded when nothing changed', async () => {
  const { drive, a, b } = await linkedPair();
  await a.sync();
  await b.sync();
  const before = [...drive.files.values()].map((file) => file.data);
  assert.equal((await a.sync()).changed, 0);
  assert.equal((await b.sync()).changed, 0);
  assert.ok([...drive.files.values()].every((file, index) => file.data === before[index]));
});

test('recordings are copied to the other PC, and removed there when deleted', async () => {
  const drive = fakeDrive();
  const a = createPc(drive);
  const b = createPc(drive);
  const filePath = 'recordings/2026/01/audio_1_abc.webm';
  fs.mkdirSync(path.dirname(a.resolveRecordingPath(filePath)), { recursive: true });
  fs.writeFileSync(a.resolveRecordingPath(filePath), 'sound');
  a.addNote('Voice', null, { filePath });
  await a.sync();
  await b.sync();
  assert.equal(fs.readFileSync(b.resolveRecordingPath(filePath), 'utf8'), 'sound');

  a.deleteNote('Voice');
  await a.sync();
  await b.sync();
  assert.equal(fs.existsSync(b.resolveRecordingPath(filePath)), false);
  assert.ok(drive.names().includes('rec-audio_1_abc.webm'), 'kept in Drive for restore');

  minute += 31 * 24 * 60;
  await a.sync();
  assert.ok(!drive.names().includes('rec-audio_1_abc.webm'), 'removed from Drive after 30 days');
});

test('recordings stay on the PC when turned off', async () => {
  const drive = fakeDrive();
  const a = createPc(drive, { includeRecordings: false });
  const filePath = 'recordings/2026/01/audio_2_abc.webm';
  fs.mkdirSync(path.dirname(a.resolveRecordingPath(filePath)), { recursive: true });
  fs.writeFileSync(a.resolveRecordingPath(filePath), 'sound');
  a.addNote('Voice', null, { filePath });
  await a.sync();
  assert.ok(!drive.names().some((name) => name.startsWith('rec-')));
});

test('restore brings back a deleted note on every PC', async () => {
  const { a, b } = await linkedPair();
  minute += 24 * 60;
  await a.sync(); // today's backup holds the note
  a.deleteNote('Shopping');
  await a.sync();
  await b.sync();

  const [latest] = await a.engine.listBackups();
  tick();
  assert.equal(await a.engine.restore(latest.id), 1);
  await a.sync();
  await b.sync();
  assert.deepEqual(a.notes(), [{ title: 'Shopping', content: 'milk' }]);
  assert.deepEqual(b.notes(), a.notes());
});

test('only the last 7 daily backups are kept', async () => {
  const drive = fakeDrive();
  const a = createPc(drive);
  a.addNote('Shopping', 'milk');
  for (let day = 0; day < 10; day += 1) {
    minute += 24 * 60;
    await a.sync();
  }
  assert.equal((await a.engine.listBackups()).length, 7);
});

test('badly formed downloaded records are ignored', () => {
  const good = {
    uid: 'a'.repeat(32),
    title: 't',
    content: null,
    note_type: 'audio',
    file_path: 'recordings/2026/01/a.webm',
    duration_seconds: 1,
    is_favorite: 0,
    created_at: at(0),
    updated_at: at(0),
  };
  const snapshot = sanitizeSnapshot({
    format: 1,
    notes: [
      good,
      { ...good, file_path: '../../evil.webm' },
      { ...good, file_path: 'recordings/2026/01/../../../evil.webm' },
      { ...good, title: 'x'.repeat(201) },
      { ...good, uid: "'; DROP TABLE notes; --" },
      null,
    ],
  });
  assert.equal(snapshot.notes.length, 1);
  assert.equal(sanitizeSnapshot({ format: 2 }), null);
});

test('switching account forgets what was synced but keeps the notes', async () => {
  const { a } = await linkedPair();
  repo.resetSyncState(a.db);
  assert.equal(repo.getMeta(a.db, 'seen'), null);
  assert.equal(a.notes().length, 1);
});
