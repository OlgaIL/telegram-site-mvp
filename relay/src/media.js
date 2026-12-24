import { createHash } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { createSignedSender } from './delivery.js';

const MAX_BYTES = 10 * 1024 * 1024;
const DOWNLOAD_RETRIES = [5_000, 30_000, 120_000, 600_000, 3_600_000];

async function savePhoto(filename, bytes) {
  const temp = `${filename}.tmp`;
  try {
    const out = await open(temp, 'w', 0o600);
    try { await out.writeFile(bytes); await out.sync(); } finally { await out.close(); }
    await rename(temp, filename);
    if (process.platform !== 'win32') {
      const directory = await open(path.dirname(filename), 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    }
  } finally { await unlink(temp).catch(() => {}); }
}

export function createMediaDelivery({ api, dataDirectory, now = Date.now, ...options }) {
  const send = createSignedSender({ ...options, now });
  const directory = path.resolve(dataDirectory, 'media');
  return async (queue, signal) => {
    const row = queue.pendingPhoto(now());
    if (!row || signal?.aborted) return 'waiting';
    const cacheKey = createHash('sha256').update(row.file_unique_id).digest('hex');
    const filename = path.join(directory, `${cacheKey}.jpg`);
    const markRetry = (reason, delay, failed = false) => {
      queue.markPhoto(row, { state: failed ? 'failed' : 'pending', next: now() + delay, reason });
      return failed ? 'failed' : reason;
    };

    let bytes;
    try {
      try { bytes = await readFile(filename); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        const info = await api.call('getFile', { file_id: row.file_id });
        bytes = await api.download(info.file_path);
        if (bytes.length > MAX_BYTES || bytes.subarray(0, 3).toString('hex') !== 'ffd8ff') return markRetry('invalid_photo', 0, true);
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await savePhoto(filename, bytes);
      }
    } catch {
      return signal?.aborted ? 'stopped' : markRetry('download_failed', DOWNLOAD_RETRIES[Math.min(row.attempts, DOWNLOAD_RETRIES.length - 1)], now() - row.received_at >= 86_400_000);
    }
    const retryDelay = Math.min(300_000, 1000 * 2 ** Math.min(row.attempts, 9));
    try {
      const response = await send({ method: 'PUT', path: `/telegram/ingest/media/${row.file_unique_id}`,
        botId: row.bot_id, contentType: 'image/jpeg', extension: '.jpg', body: bytes, signal });
      if (response.status === 200) {
        const { status } = await response.json();
        if (status === 'stored' || status === 'exists') {
          queue.markPhoto(row, { state: 'uploaded', uploaded: now() });
          return status;
        }
        return markRetry('invalid_ack', retryDelay);
      }
      await response.body?.cancel().catch(() => {});
      const status = response.status;
      return markRetry(`http_${status}`, [401, 403].includes(status) ? 300_000 : retryDelay,
        status === 409 || (row.attempts >= 4 && [400, 404, 405, 413, 415, 422].includes(status)));
    } catch { return signal?.aborted ? 'stopped' : markRetry('network', retryDelay); }
  };
}
