import { readFile } from 'node:fs/promises';
import path from 'node:path';
import signing from '../signature.cjs';
import relayPackage from '../package.json' with { type: 'json' };
import { createSignedSender } from './delivery.js';

const { HEARTBEAT_PATH, JSON_TYPE } = signing;

export function heartbeatPingUrl(value) {
  if (!value) return null;
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('Invalid heartbeat URL');
  return url;
}

export function createHeartbeat({ dataDirectory, botId, pingUrl = null, now = Date.now, ...options }) {
  const send = createSignedSender({ ...options, now });
  async function lastBackup(at) {
    try {
      const marker = JSON.parse(await readFile(path.join(dataDirectory, 'last-backup-ok.json'), 'utf8'));
      const completed = Date.parse(marker.completed_at);
      if (marker.bot_id === botId && Number.isFinite(completed) && completed <= at) return new Date(completed).toISOString();
    } catch { /* Missing or invalid backup markers leave the health check degraded. */ }
    return null;
  }

  async function ping(pollAge, signal) {
    if (!pingUrl || !Number.isFinite(pollAge) || pollAge >= 180_000) return true;
    const deadline = AbortSignal.timeout(10_000);
    try {
      const response = await fetch(pingUrl, { redirect: 'error', signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
      await response.body?.cancel().catch(() => {});
      return response.ok;
    } catch { return false; }
  }

  return async (queue, lastPollOkAt, signal) => {
    const at = now();
    const body = JSON.stringify({
      bot_id: botId, sent_at: new Date(at).toISOString(), last_poll_ok_at: lastPollOkAt,
      last_backup_ok_at: await lastBackup(at), relay_version: relayPackage.version, ...queue.stats(at),
    });
    const [response, pingOk] = await Promise.all([
      send({ method: 'POST', path: HEARTBEAT_PATH, botId, contentType: JSON_TYPE, body, signal }),
      ping(at - Date.parse(lastPollOkAt), signal),
    ]);
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      return `http_${response.status}`;
    }
    if ((await response.json()).status !== 'stored') return 'invalid_ack';
    return pingOk ? 'ok' : 'ping_failed';
  };
}
