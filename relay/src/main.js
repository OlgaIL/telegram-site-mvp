import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { createTelegram } from '../probe.mjs';
import { openQueue } from './queue.js';
import { createDelivery } from './delivery.js';
import { createMediaDelivery } from './media.js';

export async function collectOnce(api, queue, now = Date.now) {
  const offset = queue.offset(now());
  const updates = await api.call('getUpdates', {
    ...(offset === undefined ? {} : { offset }), timeout: 50,
    allowed_updates: ['channel_post', 'edited_channel_post', 'my_chat_member'],
  });
  // The next getUpdates request is the acknowledgement. It can only read a committed offset.
  queue.enqueue(updates, now());
  return updates.length;
}

export async function runRelay(settings, { signal, log = console.log } = {}) {
  const { BOT_TOKEN, EXPECTED_BOT_ID, RELAY_DATA_DIR, INGEST_BASE_URL, RELAY_INGEST_KEY_ID, RELAY_INGEST_SECRET } = settings;
  if (settings.RELAY_INSTANCE !== 'test' || !RELAY_DATA_DIR || !/^[1-9]\d*$/.test(EXPECTED_BOT_ID ?? '')) {
    throw new Error('Stage 2 requires RELAY_INSTANCE=test, EXPECTED_BOT_ID and RELAY_DATA_DIR');
  }
  if (['tg4you.ru', 'www.tg4you.ru'].includes(new URL(INGEST_BASE_URL).hostname.replace(/\.$/, ''))) {
    throw new Error('The test relay requires a separate staging destination');
  }
  const target = { baseUrl: INGEST_BASE_URL, keyId: RELAY_INGEST_KEY_ID, secret: RELAY_INGEST_SECRET };
  const deliver = createDelivery(target);
  const api = createTelegram(BOT_TOKEN, { signal });
  const deliverPhoto = createMediaDelivery({ ...target, api, dataDirectory: RELAY_DATA_DIR });
  const me = await api.call('getMe');
  if (String(me?.id) !== EXPECTED_BOT_ID || me?.username?.toLowerCase() !== 'tg4you_local_test_bot') throw new Error('Unexpected bot identity');
  if ((await api.call('getWebhookInfo')).url) throw new Error('Test bot has a webhook configured');
  const queue = openQueue(RELAY_DATA_DIR, Number(EXPECTED_BOT_ID));
  const wait = ms => delay(ms, undefined, { signal }).catch(error => { if (!signal?.aborted) throw error; });
  async function poll() {
    while (!signal?.aborted) {
      try {
        const count = await collectOnce(api, queue);
        if (count) log(JSON.stringify({ kind: 'queued', count }));
      } catch {
        if (signal?.aborted) break;
        log(JSON.stringify({ kind: 'poll_failed' }));
        await wait(30_000);
      }
    }
  }
  async function deliverLoop(send, kind) {
    while (!signal?.aborted) {
      try {
        const status = await send(queue, signal);
        if (status !== 'waiting') log(JSON.stringify({ kind, status }));
      } catch { log(JSON.stringify({ kind, status: 'failed' })); }
      await wait(250);
    }
  }
  try { await Promise.all([poll(), deliverLoop(deliver, 'delivery'), deliverLoop(deliverPhoto, 'media_delivery')]); } finally { queue.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const controller = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => controller.abort());
  runRelay(process.env, { signal: controller.signal }).catch(() => {
    console.error('Relay could not start. Check test bot identity, webhook, and relay settings.');
    process.exitCode = 1;
  });
}
