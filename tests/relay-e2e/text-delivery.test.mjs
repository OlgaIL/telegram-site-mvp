import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import express from 'express';
import { PGlite } from '@electric-sql/pglite';
import routes from '../../server/routes/telegram-ingest.routes.js';
import signing from '../../relay/signature.cjs';
import { collectOnce, relayProfile, runRelay } from '../../relay/src/main.js';
import { openQueue } from '../../relay/src/queue.js';
import { createDelivery, createSignedSender } from '../../relay/src/delivery.js';
import { createMediaDelivery } from '../../relay/src/media.js';

const botId = 123;
const secret = '01'.repeat(32);
const keyId = 'local-test';
const date = 1795780800;
const { EVENT_PATH, JSON_TYPE, signRequest } = signing;

function update(id, text, edited = false) {
  return { update_id: id, [edited ? 'edited_channel_post' : 'channel_post']: {
    message_id: 7, date, ...(edited ? { edit_date: date + 5 } : {}),
    chat: { id: -100123, type: 'channel', username: 'test_channel', title: 'Test' }, text,
  } };
}

test('signature matches the agreed fixture', async () => {
  const vector = JSON.parse(await readFile(new URL('../../docs/relay/signature-vector.json', import.meta.url), 'utf8'));
  assert.equal(signRequest(vector.secret_hex, {
    timestamp: vector.timestamp, method: vector.method, path: vector.path, botId: vector.bot_id,
    contentType: vector.content_type, extension: vector.ext, body: vector.body,
  }), vector.signature);
});

test('test relay cannot send to the live site', async () => {
  await assert.rejects(runRelay({ RELAY_INSTANCE: 'test', EXPECTED_BOT_ID: '9173812389', RELAY_DATA_DIR: 'unused',
    INGEST_BASE_URL: 'https://tg4you.ru' }), /separate staging destination/);
});

test('main relay requires the main bot ID and live destination', () => {
  const settings = { RELAY_INSTANCE: 'main', EXPECTED_BOT_ID: '8628518212', RELAY_DATA_DIR: 'unused',
    INGEST_BASE_URL: 'https://tg4you.ru' };
  assert.equal(relayProfile(settings).username, 'test_site_mvp_bot');
  assert.throws(() => relayProfile({ ...settings, EXPECTED_BOT_ID: '9173812389' }), /does not match/);
  assert.throws(() => relayProfile({ ...settings, INGEST_BASE_URL: 'https://stage.example.com' }), /live destination/);
});

test('durable queue delivers and recovers text, edits and photos over HTTP', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'relay-e2e-'));
  let queue = openQueue(dir, botId);
  const db = new PGlite();
  t.after(async () => { queue.close(); await db.close(); await rm(dir, { recursive: true, force: true }); });
  for (const migration of ['001_create_channels.sql', '002_create_posts.sql', '010_telegram_ingest.sql']) {
    await db.exec(await readFile(new URL(`../../server/db/migrations/${migration}`, import.meta.url), 'utf8'));
  }
  let now = date * 1000;
  let failDb = true;
  let failPhotoDb = false;
  let calls = 0;
  let handlerError;
  const app = express();
  const uploadsDir = path.join(dir, 'uploads');
  app.use(routes.createIngestRouter({ keyConfig: `${keyId}:${secret}`, botConfig: String(botId), now: () => now, uploadsDir,
    onError: error => { handlerError = error; },
    pool: { connect: async () => ({ release() {}, query: (sql, params) => {
      if (failDb && sql.includes('insert into posts')) throw new Error('test database failure after inserting event');
      if (failPhotoDb && sql.includes('update relay_media set')) throw new Error('test database failure after saving photo');
      return db.query(sql, params);
    } }) } }));
  app.use('/uploads/telegram', express.static(uploadsDir));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const telegram = { async call(method, params) {
    assert.equal(method, 'getUpdates');
    return calls++ === 0 ? (assert.equal(params.offset, undefined), [update(100, 'Original')]) : (assert.equal(params.offset, 101), []);
  } };
  assert.equal(await collectOnce(telegram, queue, () => now), 1);
  queue.close();
  queue = openQueue(dir, botId);
  assert.throws(() => openQueue(dir, 456), /different bot/);
  assert.equal(await collectOnce(telegram, queue, () => now), 0);
  assert.equal(queue.head().update_id, 100);

  const options = { baseUrl, keyId, secret, allowLocalHttp: true, now: () => now, random: () => 0 };
  const deliver = createDelivery(options);
  assert.equal(await deliver(queue), 'http_500');
  assert.match(handlerError.message, /test database failure/);
  assert.equal((await db.query('select * from telegram_events')).rows.length, 0);
  assert.equal((await db.query('select * from channels')).rows.length, 0);
  assert.equal(await deliver(queue), 'waiting');

  now += 1000;
  failDb = false;
  const lostResponse = createDelivery({ ...options, fetcher: async (...args) => {
    const response = await fetch(...args);
    assert.equal((await response.json()).status, 'applied');
    throw new Error('lost acknowledgement');
  } });
  assert.equal(await lostResponse(queue), 'network');
  queue.close();
  queue = openQueue(dir, botId);
  now += 2000;
  assert.equal(await deliver(queue), 'duplicate');
  assert.equal(queue.head(), undefined);

  queue.enqueue([update(101, 'Edited', true), update(102, 'Late original')], now);
  assert.equal(await deliver(queue), 'applied');
  assert.equal(await deliver(queue), 'stale');
  assert.deepEqual((await db.query('select text from posts')).rows, [{ text: 'Edited' }]);
  assert.equal((await db.query('select * from telegram_events')).rows.length, 3);

  const body = JSON.stringify({ bot_id: botId, update_id: 103, received_at: new Date(now).toISOString(), update: update(103, 'Unauthenticated'), media: [] });
  const response = await fetch(`${baseUrl}${EVENT_PATH}`, { method: 'POST', headers: {
    'content-type': JSON_TYPE, 'x-relay-key-id': keyId, 'x-relay-bot-id': String(botId),
    'x-relay-timestamp': String(now / 1000), 'x-relay-signature': '00'.repeat(32),
  }, body });
  assert.equal(response.status, 401);
  assert.equal((await db.query('select * from telegram_events')).rows.length, 3);

  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  let photoAvailable = false;
  let downloads = 0;
  const sendPhoto = createMediaDelivery({ ...options, dataDirectory: dir, api: {
    async call(method) { assert.equal(method, 'getFile'); return { file_path: 'photos/example.jpg' }; },
    async download() { if (!photoAvailable) throw new Error('Telegram file unavailable'); downloads++; return jpg; },
  } });
  const withPhoto = update(103, 'Caption with photo', true);
  withPhoto.edited_channel_post.photo = [{ file_unique_id: 'photo_a', file_id: 'telegram-file-A', width: 20, height: 20 }];
  queue.enqueue([withPhoto], now);
  assert.equal(await sendPhoto(queue), 'download_failed');
  assert.equal(await deliver(queue), 'applied');
  assert.deepEqual((await db.query('select text,media_status from posts')).rows,
    [{ text: 'Caption with photo', media_status: 'pending' }]);

  now += 5000;
  photoAvailable = true;
  failPhotoDb = true;
  assert.equal(await sendPhoto(queue), 'http_500');
  assert.match(handlerError.message, /test database failure after saving photo/);
  assert.equal(downloads, 1);
  assert.equal((await db.query('select media_url from posts')).rows[0].media_url, null);
  failPhotoDb = false;
  now += 2000;
  handlerError = undefined;
  const photoResult = await sendPhoto(queue);
  assert.ifError(handlerError);
  assert.equal(photoResult, 'stored');
  assert.equal(downloads, 1);
  const saved = (await db.query('select media_url,media_status from posts')).rows[0];
  assert.equal(saved.media_status, 'downloaded');
  const served = await fetch(new URL(saved.media_url, baseUrl));
  assert.equal(served.status, 200);
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), jpg);

  const replacement = update(104, 'New photo', true);
  replacement.edited_channel_post.edit_date += 1;
  replacement.edited_channel_post.photo = [{ file_unique_id: 'photo_b', file_id: 'telegram-file-B', width: 20, height: 20 }];
  queue.enqueue([replacement], now);
  assert.equal(await sendPhoto(queue), 'stored');
  assert.equal(await deliver(queue), 'applied');
  const replaced = (await db.query('select media_url,media_status from posts')).rows[0];
  assert.equal(replaced.media_status, 'downloaded');
  assert.notEqual(replaced.media_url, saved.media_url);
  const send = createSignedSender(options);
  const latePhoto = await send({ method: 'PUT', path: '/telegram/ingest/media/photo_a', botId,
    body: jpg, contentType: 'image/jpeg', extension: '.jpg' });
  assert.deepEqual(await latePhoto.json(), { status: 'exists' });
  assert.equal((await db.query('select media_url from posts')).rows[0].media_url, replaced.media_url);
});
