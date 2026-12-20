const { createHash, randomUUID } = require('node:crypto');
const { createReadStream } = require('node:fs');
const { open, mkdir, rename, unlink } = require('node:fs/promises');
const path = require('node:path');
const { lockMedia } = require('./relay-ingest.service');

const MAX_PHOTO_BYTES = 10 * 1024 * 1024;

async function stagePhoto(request, uploadsDir) {
  // Staging files must never be readable through the public static media route.
  const directory = path.resolve(uploadsDir, '..', '.relay-photo-staging');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const filename = path.join(directory, `${randomUUID()}.tmp`);
  const file = await open(filename, 'wx', 0o600);
  const hash = createHash('sha256');
  let size = 0;
  let magic = Buffer.alloc(0);
  let oversized = false;
  let finished = false;
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > MAX_PHOTO_BYTES) {
        oversized = true;
        break;
      }
      if (magic.length < 3) magic = Buffer.concat([magic, chunk.subarray(0, 3 - magic.length)]);
      hash.update(chunk);
      await file.writeFile(chunk);
    }
    if (oversized) { request.resume(); return { error: 413 }; }
    if (magic.toString('hex') !== 'ffd8ff') return { error: 422 };
    await file.sync();
    finished = true;
    return { filename, size, sha256: hash.digest('hex') };
  } finally {
    await file.close();
    if (!finished) await unlink(filename).catch(() => {});
  }
}

async function existingSha(filename) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

async function storePhoto(pool, uploadsDir, botId, uniqueId, staged) {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const present = await lockMedia(client, botId, uniqueId);
    if (present.sha256 && present.sha256 !== staged.sha256) {
      await client.query('rollback');
      return 'conflict';
    }
    const basename = `relay_${botId}_${createHash('sha256').update(uniqueId).digest('hex')}.jpg`;
    const destination = path.resolve(uploadsDir, basename);
    await mkdir(uploadsDir, { recursive: true });
    let existing;
    try { existing = await existingSha(destination); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (existing && existing !== staged.sha256) {
      await client.query('rollback');
      return 'conflict';
    }
    if (!existing) await rename(staged.filename, destination);
    if (process.platform !== 'win32') {
      const directory = await open(uploadsDir, 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    }
    const url = `/uploads/telegram/${basename}`;
    await client.query(`update relay_media set sha256=$3, size=$4, media_url=$5, stored_at=now()
      where bot_id=$1 and file_unique_id=$2`, [botId, uniqueId, staged.sha256, staged.size, url]);
    await client.query(`update posts set media_url=$3, media_status='downloaded', updated_at=now()
      where source_bot_id=$1 and telegram_file_unique_id=$2 and media_type='photo'`, [botId, uniqueId, url]);
    await client.query('commit');
    return present.sha256 ? 'exists' : 'stored';
  } catch (error) {
    try { await client.query('rollback'); } catch { /* Preserve original failure. */ }
    throw error;
  } finally { client.release(); }
}

module.exports = { stagePhoto, storePhoto, MAX_PHOTO_BYTES };
