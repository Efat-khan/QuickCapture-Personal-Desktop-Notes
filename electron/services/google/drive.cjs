// The few Google Drive v3 calls sync needs, limited to the app's own hidden folder (appDataFolder).
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const API = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
// Resumable upload chunks must be a multiple of 256 KiB.
const CHUNK_BYTES = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 60_000;
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;

async function failure(response) {
  let detail = '';
  try {
    detail = (await response.json()).error?.message ?? '';
  } catch {
    // Not every error response has a JSON body.
  }
  return new Error(`Google Drive error ${response.status}${detail ? `: ${detail}` : ''}`);
}

/**
 * `getAccessToken(force)` returns a valid token; `force` asks for a new one.
 * `fetch` is Electron's net.fetch, which follows the system proxy.
 */
function createDrive({ getAccessToken, fetch, chunkBytes = CHUNK_BYTES }) {
  async function request(url, { headers, timeout = REQUEST_TIMEOUT_MS, ...options } = {}) {
    const send = async (force) =>
      fetch(url, {
        ...options,
        headers: { ...headers, Authorization: `Bearer ${await getAccessToken(force)}` },
        signal: AbortSignal.timeout(timeout),
      });
    const response = await send(false);
    // The token can expire or be replaced early; try once with a new one.
    return response.status === 401 ? send(true) : response;
  }

  async function requestJson(url, options) {
    const response = await request(url, options);
    if (!response.ok) throw await failure(response);
    return response.json();
  }

  const toSaved = (file) => ({ id: file.id, md5: file.md5Checksum });

  async function list() {
    const files = [];
    let pageToken;
    do {
      const url = new URL(API);
      url.searchParams.set('spaces', 'appDataFolder');
      url.searchParams.set('pageSize', '1000');
      url.searchParams.set('fields', 'nextPageToken,files(id,name,md5Checksum)');
      if (pageToken) url.searchParams.set('pageToken', pageToken);
      const page = await requestJson(url.toString());
      files.push(...page.files.map((file) => ({ ...toSaved(file), name: file.name })));
      pageToken = page.nextPageToken;
    } while (pageToken);
    return files;
  }

  async function downloadText(id) {
    const response = await request(`${API}/${encodeURIComponent(id)}?alt=media`);
    if (!response.ok) throw await failure(response);
    return response.text();
  }

  async function createText(name, text) {
    const boundary = `qc-${crypto.randomBytes(12).toString('hex')}`;
    const metadata = JSON.stringify({ name, parents: ['appDataFolder'] });
    const body = [
      `--${boundary}`,
      'Content-Type: application/json; charset=UTF-8',
      '',
      metadata,
      `--${boundary}`,
      'Content-Type: application/json; charset=UTF-8',
      '',
      text,
      `--${boundary}--`,
      '',
    ].join('\r\n');
    return toSaved(
      await requestJson(`${UPLOAD}?uploadType=multipart&fields=id,md5Checksum`, {
        method: 'POST',
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        body,
      })
    );
  }

  async function updateText(id, text) {
    return toSaved(
      await requestJson(`${UPLOAD}/${encodeURIComponent(id)}?uploadType=media&fields=id,md5Checksum`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: text,
      })
    );
  }

  /** Uploads a file in chunks, so a long recording doesn't have to be held in memory. */
  async function uploadFile(name, sourcePath) {
    const handle = await fs.promises.open(sourcePath, 'r');
    try {
      const { size } = await handle.stat();
      if (size === 0) return null; // nothing to keep

      const start = await request(`${UPLOAD}?uploadType=resumable&fields=id,md5Checksum`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': 'audio/webm' },
        body: JSON.stringify({ name, parents: ['appDataFolder'] }),
      });
      if (!start.ok) throw await failure(start);
      const session = start.headers.get('location');
      if (!session) throw new Error('Google Drive did not start the upload');

      const buffer = Buffer.alloc(Math.min(chunkBytes, size));
      let offset = 0;
      while (offset < size) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
        if (bytesRead === 0) throw new Error('Recording changed during upload');
        const response = await request(session, {
          method: 'PUT',
          headers: { 'Content-Range': `bytes ${offset}-${offset + bytesRead - 1}/${size}` },
          body: buffer.subarray(0, bytesRead),
          timeout: DOWNLOAD_TIMEOUT_MS,
        });
        if (response.ok) return toSaved(await response.json());
        // 308 means "send the rest"; Range says how much has arrived.
        if (response.status !== 308) throw await failure(response);
        const received = /bytes=0-(\d+)/.exec(response.headers.get('range') ?? '');
        const next = received ? Number(received[1]) + 1 : 0;
        if (next <= offset) throw new Error('Google Drive upload made no progress');
        offset = next;
      }
      throw new Error('Google Drive did not confirm the upload');
    } finally {
      await handle.close();
    }
  }

  /** Writes to a temporary file first, so a broken download never looks like a recording. */
  async function downloadFile(id, targetPath) {
    const response = await request(`${API}/${encodeURIComponent(id)}?alt=media`, { timeout: DOWNLOAD_TIMEOUT_MS });
    if (!response.ok) throw await failure(response);

    await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
    const temp = `${targetPath}.part`;
    const handle = await fs.promises.open(temp, 'w');
    try {
      for await (const chunk of response.body) await handle.write(chunk);
      await handle.close();
      await fs.promises.rename(temp, targetPath);
    } catch (error) {
      await handle.close().catch(() => {});
      await fs.promises.rm(temp, { force: true });
      throw error;
    }
  }

  async function remove(id) {
    const response = await request(`${API}/${encodeURIComponent(id)}`, { method: 'DELETE' });
    // 404: another PC removed it first.
    if (!response.ok && response.status !== 404) throw await failure(response);
  }

  return { list, downloadText, createText, updateText, uploadFile, downloadFile, remove };
}

module.exports = { createDrive };
