const { selectLargestPhoto } = require('./media.service');

const validId = value => Number.isSafeInteger(value) && value > 0;
const validUnix = value => validId(value) && value <= 253402300799;
const optionalText = value => value == null || typeof value === 'string';

function parseEvent(payload, botId) {
  const update = payload?.update;
  if (payload?.bot_id !== botId || !validId(payload.update_id) || update?.update_id !== payload.update_id ||
      typeof payload.received_at !== 'string' || !Number.isFinite(Date.parse(payload.received_at)) ||
      !Array.isArray(payload.media) || payload.media.length > 1) return null;

  const edited = update.edited_channel_post != null;
  const post = edited ? update.edited_channel_post : update.channel_post;
  if (post == null) return payload.media.length === 0 ? { payload } : null;
  if ((edited && update.channel_post != null) || post.chat?.type !== 'channel' ||
      !Number.isSafeInteger(post.chat.id) || post.chat.id >= 0 || !validId(post.message_id) ||
      !validUnix(post.date) || (edited && (!validUnix(post.edit_date) || post.edit_date < post.date)) ||
      ![post.text, post.caption, post.chat.title, post.chat.username].every(optionalText) ||
      (post.photo != null && (!Array.isArray(post.photo) || post.photo.some(photo => !photo || typeof photo !== 'object')))) return null;

  const photo = selectLargestPhoto(post.photo);
  const media = payload.media[0];
  if (photo) {
    if (typeof photo.file_id !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(photo.file_unique_id ?? '') ||
        !media || media.file_unique_id !== photo.file_unique_id || media.state !== 'pending') return null;
  } else if (media) return null;

  return { payload, post, edited, photo, version: edited ? post.edit_date : post.date };
}

async function saveEvent(pool, event) {
  const { payload, post } = event;
  const client = await pool.connect();
  try {
    await client.query('begin');
    const inserted = await client.query(`
      insert into telegram_events (bot_id, update_id, received_at, status, payload)
      values ($1, $2, $3, 'ignored', $4)
      on conflict (bot_id, update_id) do nothing returning bot_id`,
    [payload.bot_id, payload.update_id, payload.received_at, JSON.stringify(payload)]);
    let status = 'duplicate';
    if (inserted.rows.length) {
      status = post ? await savePost(client, event) : 'ignored';
      if (status === 'conflict') {
        await client.query('rollback');
        return status;
      }
      await client.query('update telegram_events set status = $3 where bot_id = $1 and update_id = $2',
        [payload.bot_id, payload.update_id, status]);
    }
    await client.query('commit');
    return status;
  } catch (error) {
    try { await client.query('rollback'); } catch { /* Preserve the original failure. */ }
    throw error;
  } finally {
    client.release();
  }
}

async function savePost(client, { payload, post, edited, photo, version }) {
  // Lock the media row first, using the same order as the uploader. A photo and its
  // post can arrive concurrently and whichever commits last will see the other.
  const storedMedia = photo ? await lockMedia(client, payload.bot_id, photo.file_unique_id) : null;
  await client.query('insert into channels (telegram_chat_id) values ($1) on conflict do nothing', [post.chat.id]);
  // Serialize versions of the same channel, including the first arrival for a new post.
  const channel = (await client.query('select id from channels where telegram_chat_id = $1 for update', [post.chat.id])).rows[0];
  const previous = (await client.query(`
    select *, extract(epoch from coalesce(version_ts, edited_at, published_at, created_at)) as version_seconds
    from posts where channel_id = $1 and telegram_message_id = $2`, [channel.id, post.message_id])).rows[0];
  const fileUniqueId = photo?.file_unique_id ?? null;
  if (previous) {
    const savedVersion = Number(previous.version_seconds);
    if (version < savedVersion) return 'stale';
    if (version === savedVersion) {
      if (String(previous.source_bot_id) === String(payload.bot_id)) {
        if (payload.update_id <= Number(previous.source_update_id)) return 'stale';
      } else {
        const sameContent = previous.text === (post.text ?? null) && previous.caption === (post.caption ?? null) &&
          previous.telegram_file_unique_id === fileUniqueId;
        return sameContent ? 'stale' : 'conflict';
      }
    }
  }

  const username = post.chat.username ?? null;
  const originalUrl = username && /^[A-Za-z0-9_]+$/.test(username) ? `https://t.me/${username}/${post.message_id}` : null;
  await client.query('update channels set username = $2, title = $3, updated_at = now() where id = $1',
    [channel.id, username, post.chat.title ?? null]);
  await client.query(`
    insert into posts (channel_id, telegram_message_id, text, caption, media_type, telegram_file_id, media_status,
      original_url, published_at, edited_at, telegram_file_unique_id, version_ts, source_bot_id, source_update_id, media_url)
    values ($1, $2, $3, $4, $5, $6, $7, $8, to_timestamp($9), to_timestamp($10), $11, to_timestamp($12), $13, $14, $15)
    on conflict (channel_id, telegram_message_id) do update set
      text = excluded.text, caption = excluded.caption, media_type = excluded.media_type,
      telegram_file_id = excluded.telegram_file_id,
      media_status = case when excluded.media_type = 'photo' and posts.telegram_file_unique_id = excluded.telegram_file_unique_id
        and posts.media_status = 'downloaded' then posts.media_status else excluded.media_status end,
      media_url = case when excluded.media_type = 'photo' then coalesce(excluded.media_url, posts.media_url) else null end,
      original_url = excluded.original_url, edited_at = coalesce(excluded.edited_at, posts.edited_at),
      telegram_file_unique_id = excluded.telegram_file_unique_id, version_ts = excluded.version_ts,
      source_bot_id = excluded.source_bot_id, source_update_id = excluded.source_update_id, updated_at = now()`,
  [channel.id, post.message_id, post.text ?? null, post.caption ?? null, photo ? 'photo' : 'none',
    photo?.file_id ?? null, storedMedia?.media_url ? 'downloaded' : photo ? 'pending' : 'none', originalUrl, post.date, edited ? post.edit_date : null,
    fileUniqueId, version, payload.bot_id, payload.update_id, storedMedia?.media_url ?? null]);
  return 'applied';
}

async function lockMedia(client, botId, uniqueId) {
  const key = [botId, uniqueId];
  await client.query('insert into relay_media (bot_id, file_unique_id) values ($1, $2) on conflict do nothing', key);
  return (await client.query('select * from relay_media where bot_id = $1 and file_unique_id = $2 for update', key)).rows[0];
}

module.exports = { parseEvent, saveEvent, lockMedia };
