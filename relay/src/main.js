import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { createTelegram } from '../probe.mjs';
import { openQueue } from './queue.js';
import { createDelivery } from './delivery.js';
import { createMediaDelivery } from './media.js';
import { createHeartbeat, heartbeatPingUrl } from './heartbeat.js';

const liveOrigin = 'https://tg4you.ru';
const bots = new Map([
  ['test', { id: '9173812389', username: 'tg4you_local_test_bot' }],
  ['main', { id: '8628518212', username: 'test_site_mvp_bot' }],
]);

export function relayProfile({ RELAY_INSTANCE, EXPECTED_BOT_ID, RELAY_DATA_DIR, INGEST_BASE_URL }) {
  const bot = bots.get(RELAY_INSTANCE);
  if (!bot || !RELAY_DATA_DIR) throw new Error('RELAY_INSTANCE and RELAY_DATA_DIR are required');
  const destination = new URL(INGEST_BASE_URL);
  if (RELAY_INSTANCE === 'test' && ['tg4you.ru', 'www.tg4you.ru'].includes(destination.hostname.replace(/\.$/, ''))) {
    throw new Error('The test relay requires a separate staging destination');
  }
  if (RELAY_INSTANCE === 'main' && destination.origin !== liveOrigin) throw new Error('The main relay requires the live destination');
  if (EXPECTED_BOT_ID !== bot.id) throw new Error('EXPECTED_BOT_ID does not match the relay instance');
  return bot;
}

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
  const bot = relayProfile(settings);
  const target = { baseUrl: INGEST_BASE_URL, keyId: RELAY_INGEST_KEY_ID, secret: RELAY_INGEST_SECRET };
  const deliver = createDelivery(target);
  const api = createTelegram(BOT_TOKEN, { signal });
  const deliverPhoto = createMediaDelivery({ ...target, api, dataDirectory: RELAY_DATA_DIR });
  const heartbeat = createHeartbeat({ ...target, dataDirectory: RELAY_DATA_DIR,
    botId: Number(EXPECTED_BOT_ID), pingUrl: heartbeatPingUrl(settings.HEALTHCHECK_PING_URL) });
  const me = await api.call('getMe');
  if (String(me?.id) !== bot.id || me?.username?.toLowerCase() !== bot.username) throw new Error('Unexpected bot identity');
  if ((await api.call('getWebhookInfo')).url) throw new Error('The selected bot has a webhook configured');
  const queue = openQueue(RELAY_DATA_DIR, Number(EXPECTED_BOT_ID));
  const wait = ms => delay(ms, undefined, { signal }).catch(error => { if (!signal?.aborted) throw error; });
  let lastPollOkAt = null;
  async function poll() {
    while (!signal?.aborted) {
      try {
        const count = await collectOnce(api, queue);
        lastPollOkAt = new Date().toISOString();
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
  async function reportHealth() {
    while (!signal?.aborted) {
      try {
        const status = await heartbeat(queue, lastPollOkAt, signal);
        if (status !== 'ok' && !signal?.aborted) log(JSON.stringify({ kind: 'heartbeat', status }));
      } catch {
        if (!signal?.aborted) log(JSON.stringify({ kind: 'heartbeat', status: 'failed' }));
      }
      await wait(60_000);
    }
  }
  try { await Promise.all([poll(), deliverLoop(deliver, 'delivery'), deliverLoop(deliverPhoto, 'media_delivery'), reportHealth()]); } finally { queue.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const controller = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => controller.abort());
  runRelay(process.env, { signal: controller.signal }).catch(() => {
    console.error('Relay could not start. Check bot identity, webhook, and relay settings.');
    process.exitCode = 1;
  });
}
