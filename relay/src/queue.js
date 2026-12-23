import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { largestPhoto } from './delivery.js';

const DAY = 24 * 60 * 60 * 1000;

export function openQueue(directory, botId) {
  if (!Number.isSafeInteger(botId) || botId <= 0) throw new Error('Invalid relay bot ID');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(directory, 'queue.sqlite'), { timeout: 5000 });
  try {
    db.exec(`
      pragma journal_mode = wal;
      pragma synchronous = full;
      create table if not exists meta (key text primary key, value text not null);
      create table if not exists updates (
        seq integer primary key autoincrement, bot_id integer not null, update_id integer not null,
        received_at integer not null, raw_json text not null, state text not null default 'ready',
        attempts integer not null default 0, next_attempt_at integer not null default 0,
        delivered_at integer, last_error text, unique (bot_id, update_id),
        check (state in ('ready','delivered','dead'))
      );
      create index if not exists updates_ready on updates (seq) where state = 'ready';
      create table if not exists media (
        bot_id integer not null, file_unique_id text not null, file_id text not null,
        received_at integer not null, state text not null default 'pending', attempts integer not null default 0,
        next_attempt_at integer not null default 0, last_error text, uploaded_at integer,
        primary key (bot_id, file_unique_id), check (state in ('pending','uploaded','failed'))
      );`);
    const meta = db.prepare('select value from meta where key = ?');
    const setMeta = db.prepare('insert into meta values (?, ?) on conflict(key) do update set value = excluded.value');
    const owner = db.prepare("insert into meta values ('bot_id', ?) on conflict(key) do nothing");
    owner.run(String(botId));
    if (meta.get('bot_id').value !== String(botId)) throw new Error('Queue belongs to a different bot');
    const insert = db.prepare('insert into updates (bot_id, update_id, received_at, raw_json) values (?, ?, ?, ?) on conflict(bot_id, update_id) do nothing');
    const head = db.prepare("select * from updates where state = 'ready' order by seq limit 1");
    const mark = db.prepare("update updates set state=?, attempts=attempts+1, next_attempt_at=?, delivered_at=?, last_error=? where seq=? and state='ready'");
    const addPhoto = db.prepare('insert into media (bot_id,file_unique_id,file_id,received_at) values (?,?,?,?) on conflict do nothing');
    const pendingPhoto = db.prepare("select * from media where state='pending' and next_attempt_at<=? order by received_at, file_unique_id limit 1");
    const markPhoto = db.prepare("update media set state=?, attempts=attempts+1, next_attempt_at=?, last_error=?, uploaded_at=? where bot_id=? and file_unique_id=? and state='pending'");
    const updateStats = db.prepare(`select count(*) filter (where state = 'ready') as depth,
      min(received_at) filter (where state = 'ready') as oldest,
      count(*) filter (where state = 'dead') as dead from updates where state in ('ready','dead')`);
    const mediaStats = db.prepare(`select count(*) filter (where state = 'pending') as depth,
      min(received_at) filter (where state = 'pending') as oldest,
      count(*) filter (where state = 'failed') as dead from media where state in ('pending','failed')`);
    return {
      offset(now = Date.now()) {
        const lastBatch = Number(meta.get('last_batch_at')?.value);
        // After the retention window there is nothing left to acknowledge from that batch.
        if (!Number.isFinite(lastBatch) || now - lastBatch >= DAY) return undefined;
        return Number(meta.get('poll_offset').value);
      },
      enqueue(updates, now = Date.now()) {
        if (!Array.isArray(updates) || updates.some(update => !Number.isSafeInteger(update?.update_id) || update.update_id < 1 || update.update_id >= Number.MAX_SAFE_INTEGER)) {
          throw new Error('Invalid Telegram batch');
        }
        if (!updates.length) return;
        db.exec('begin immediate');
        try {
          for (const update of updates) {
            insert.run(botId, update.update_id, now, JSON.stringify(update));
            const photo = largestPhoto((update.edited_channel_post || update.channel_post)?.photo);
            if (photo && typeof photo.file_id === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(photo.file_unique_id ?? '')) {
              addPhoto.run(botId, photo.file_unique_id, photo.file_id, now);
            }
          }
          setMeta.run('poll_offset', String(Math.max(...updates.map(update => update.update_id)) + 1));
          setMeta.run('last_batch_at', String(now));
          db.exec('commit');
        } catch (error) {
          db.exec('rollback');
          throw error;
        }
      },
      head: () => head.get(),
      mark: (row, { state, next = 0, delivered = null, reason = null }) => mark.run(state, next, delivered, reason, row.seq),
      pendingPhoto: at => pendingPhoto.get(at),
      markPhoto: (row, { state, next = 0, reason = null, uploaded = null }) => markPhoto.run(state, next, reason, uploaded, row.bot_id, row.file_unique_id),
      stats(now) {
        const events = updateStats.get();
        const photos = mediaStats.get();
        const lastBatch = Number(meta.get('last_batch_at')?.value);
        const age = receivedAt => receivedAt === null ? 0 : Math.max(0, Math.floor((now - receivedAt) / 1000));
        return {
          queue_depth: events.depth,
          oldest_undelivered_age_sec: age(events.oldest),
          media_pending: photos.depth,
          oldest_media_age_sec: age(photos.oldest),
          dead_letters: events.dead + photos.dead,
          last_update_at: Number.isFinite(lastBatch) ? new Date(lastBatch).toISOString() : null,
        };
      },
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
