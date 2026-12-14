// One sync run, backups and restore. The database, Drive and file paths are passed in (see tests/).
//
// Files in Drive:
//   device-<id>.json        everything on one PC; only that PC writes it, so PCs never overwrite each other
//   backup-YYYY-MM-DD.json  the data as it was at the first sync of that day
//   rec-<file name>         a voice recording
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const repo = require('../../database/syncRepository.cjs');
const { sanitizeSnapshot, normalizeRecordingPath } = require('./merge.cjs');

const DEVICE_FILE = /^device-[\w-]+\.json$/;
const BACKUP_FILE = /^backup-(\d{4}-\d{2}-\d{2})\.json$/;
const BACKUPS_KEPT = 7;
// A deleted recording stays in Drive longer than any backup that still lists its note.
const DELETED_RECORDING_DAYS = 30;

const recordingName = (filePath) => `rec-${path.posix.basename(normalizeRecordingPath(filePath))}`;

function localDay(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function parseSnapshot(text) {
  try {
    return sanitizeSnapshot(JSON.parse(text));
  } catch {
    return null;
  }
}

function createSyncEngine({ db, drive, resolveRecordingPath, includeRecordings, now = () => new Date() }) {
  function getDeviceId() {
    let id = repo.getMeta(db, 'deviceId');
    if (!id) {
      id = crypto.randomUUID();
      repo.setMeta(db, 'deviceId', id);
    }
    return id;
  }

  async function removeLocalRecordings(filePaths) {
    const stillUsed = new Set(repo.listRecordingPaths(db).map(normalizeRecordingPath));
    for (const filePath of filePaths) {
      if (stillUsed.has(normalizeRecordingPath(filePath))) continue;
      const absolutePath = resolveRecordingPath(filePath);
      if (absolutePath) await fs.promises.rm(absolutePath, { force: true }).catch(() => {});
    }
  }

  /** Merges every PC file that changed since it was last read. */
  async function pull(files) {
    const seen = repo.getMeta(db, 'seen') ?? {};
    let changed = 0;
    let unreadable = 0;
    for (const file of files.filter(({ name }) => DEVICE_FILE.test(name))) {
      if (seen[file.id] === file.md5) continue;
      const snapshot = parseSnapshot(await drive.downloadText(file.id));
      if (!snapshot) {
        unreadable += 1;
        continue;
      }
      const result = repo.applySnapshot(db, snapshot);
      changed += result.changed;
      await removeLocalRecordings(result.removedFiles);
      seen[file.id] = file.md5;
      repo.setMeta(db, 'seen', seen);
    }
    return { changed, unreadable };
  }

  /** Uploads this PC's file, if anything changed. */
  async function push(files, snapshot, text) {
    const name = `device-${getDeviceId()}.json`;
    const existing = files.find((file) => file.name === name);
    const hash = crypto.createHash('sha256').update(text).digest('hex');
    if (existing && repo.getMeta(db, 'uploadedHash') === hash) return;

    const saved = existing ? await drive.updateText(existing.id, text) : await drive.createText(name, text);
    repo.setMeta(db, 'uploadedHash', hash);
    // Our own upload doesn't need to be read back.
    repo.setMeta(db, 'seen', { ...repo.getMeta(db, 'seen'), [saved.id]: saved.md5 });
    repo.markSynced(db, snapshot.notes);
  }

  async function backUp(files, snapshot, text) {
    const today = localDay(now());
    if (repo.getMeta(db, 'lastBackupDay') === today) return;
    if (snapshot.notes.length + snapshot.todos.length + snapshot.reminders.length === 0) return;

    const name = `backup-${today}.json`;
    let backups = files.filter((file) => BACKUP_FILE.test(file.name));
    // Another PC may have made today's backup already; the first one is the one to keep.
    if (!backups.some((file) => file.name === name)) {
      backups = [...backups, { ...(await drive.createText(name, text)), name }];
    }
    backups.sort((a, b) => b.name.localeCompare(a.name));
    for (const old of backups.slice(BACKUPS_KEPT)) await drive.remove(old.id);
    repo.setMeta(db, 'lastBackupDay', today);
  }

  /** Uploads and downloads recordings. One failing file doesn't stop the others. */
  async function syncRecordings(files, snapshot) {
    const remote = new Map(files.filter(({ name }) => name.startsWith('rec-')).map((file) => [file.name, file]));
    let changed = 0;
    let failed = 0;

    if (includeRecordings()) {
      for (const filePath of repo.listRecordingPaths(db)) {
        const absolutePath = resolveRecordingPath(filePath);
        if (!absolutePath) continue;
        const name = recordingName(filePath);
        const isLocal = fs.existsSync(absolutePath);
        try {
          if (isLocal && !remote.has(name)) {
            await drive.uploadFile(name, absolutePath);
          } else if (!isLocal && remote.has(name)) {
            await drive.downloadFile(remote.get(name).id, absolutePath);
            changed += 1;
          }
        } catch (error) {
          console.error(`Could not sync recording ${name}`, error);
          failed += 1;
        }
      }
    }

    const cutoff = new Date(now().getTime() - DELETED_RECORDING_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const stillUsed = new Set(repo.listRecordingPaths(db).map(recordingName));
    for (const { file_path: filePath, deleted_at: deletedAt } of snapshot.tombstones) {
      if (!filePath || deletedAt > cutoff) continue;
      const name = recordingName(filePath);
      if (!remote.has(name) || stillUsed.has(name)) continue;
      await drive.remove(remote.get(name).id);
      remote.delete(name);
    }

    return { changed, failed };
  }

  /** Returns how many local records changed, and a warning if something had to be skipped. */
  async function run() {
    const files = await drive.list();
    const pulled = await pull(files);
    const snapshot = repo.exportSnapshot(db);
    const text = JSON.stringify(snapshot);
    await push(files, snapshot, text);
    await backUp(files, snapshot, text);
    const recordings = await syncRecordings(files, snapshot);

    let warning = null;
    if (pulled.unreadable > 0) warning = 'Some data could not be read. Update QuickCapture on all your PCs.';
    else if (recordings.failed > 0) warning = `${recordings.failed} recording(s) could not be synced. Will retry.`;
    return { changed: pulled.changed + recordings.changed, warning };
  }

  /** Newest first: [{ id, day }] */
  async function listBackups() {
    const files = await drive.list();
    return files
      .flatMap((file) => {
        const match = BACKUP_FILE.exec(file.name);
        return match ? [{ id: file.id, day: match[1] }] : [];
      })
      .sort((a, b) => b.day.localeCompare(a.day));
  }

  /** Returns how many records were brought back. Their recordings are downloaded by the next run. */
  async function restore(backupId) {
    const snapshot = parseSnapshot(await drive.downloadText(backupId));
    if (!snapshot) throw new Error('This backup could not be read');
    return repo.restoreSnapshot(db, snapshot, now().toISOString());
  }

  return { run, listBackups, restore };
}

module.exports = { createSyncEngine };
