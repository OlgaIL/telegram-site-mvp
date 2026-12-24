import signing from '../signature.cjs';

const { EVENT_PATH, JSON_TYPE, signRequest } = signing;
const accepted = new Set(['applied', 'duplicate', 'stale', 'ignored']);
const limitedRetries = new Set([400, 404, 405, 413, 415, 422]);

export function largestPhoto(photos) {
  if (!Array.isArray(photos)) return null;
  return photos.reduce((best, photo) => {
    const area = photo.width * photo.height;
    const bestArea = best ? best.width * best.height : 0;
    return !best || area > bestArea || (area === bestArea && (photo.file_size || 0) > (best.file_size || 0)) ? photo : best;
  }, null);
}

function retryAfter(header, now) {
  if (!header) return 0;
  if (/^\d+$/.test(header)) return Number(header) * 1000;
  return Math.max(0, Date.parse(header) - now) || 0;
}

export function createSignedSender({ baseUrl, keyId, secret, allowLocalHttp = false, fetcher = fetch, now = Date.now }) {
  const base = new URL(baseUrl);
  const localHttp = allowLocalHttp && base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
  if ((!localHttp && base.protocol !== 'https:') || base.username || base.password || base.pathname !== '/' || base.search || base.hash) throw new Error('Invalid ingest base URL');
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(keyId ?? '') || !/^[a-f0-9]{64}$/i.test(secret ?? '')) throw new Error('Invalid ingest signing settings');
  return async ({ method, path, botId, body, contentType, extension = '', signal }) => {
    const timestamp = String(Math.floor(now() / 1000));
    const signature = signRequest(secret, { timestamp, method, path, botId, contentType, extension, body });
    const timeout = AbortSignal.timeout(15_000);
    return fetcher(new URL(path, base), { method, redirect: 'manual', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { 'content-type': contentType, 'x-relay-key-id': keyId, 'x-relay-bot-id': String(botId),
        'x-relay-timestamp': timestamp, 'x-relay-signature': signature, ...(extension ? { 'x-relay-file-ext': extension } : {}) }, body });
  };
}

export function createDelivery(options) {
  const { now = Date.now, random = Math.random } = options;
  const send = createSignedSender(options);

  return async function deliverNext(queue, signal) {
    const at = now();
    const row = queue.head();
    if (!row || row.next_attempt_at > at || signal?.aborted) return 'waiting';

    const update = JSON.parse(row.raw_json);
    const photo = largestPhoto((update.edited_channel_post || update.channel_post)?.photo);
    const body = JSON.stringify({
      bot_id: row.bot_id, update_id: row.update_id, received_at: new Date(row.received_at).toISOString(), update,
      media: photo ? [{ file_unique_id: photo.file_unique_id, state: 'pending' }] : [],
    });
    const pause = Math.min(300_000, 1000 * 2 ** Math.min(row.attempts, 9));
    const retry = (reason, minimum = 0) => {
      queue.mark(row, { state: 'ready', next: now() + Math.max(minimum, pause + Math.floor(random() * 1000)), reason });
      return reason;
    };
    let response;
    try {
      response = await send({ method: 'POST', path: EVENT_PATH, botId: row.bot_id, contentType: JSON_TYPE, body, signal });
    } catch { return signal?.aborted ? 'stopped' : retry('network'); }

    if (response.status === 200) {
      let acknowledgement;
      try { acknowledgement = await response.json(); } catch { return retry('invalid_ack'); }
      if (!accepted.has(acknowledgement?.status)) return retry('invalid_ack');
      queue.mark(row, { state: 'delivered', delivered: now() });
      return acknowledgement.status;
    }
    const status = response.status;
    const reason = `http_${status}`;
    const retryHeader = response.headers.get('retry-after');
    await response.body?.cancel().catch(() => {});
    if (status === 409 || (limitedRetries.has(status) && row.attempts >= 4)) {
      queue.mark(row, { state: 'dead', reason });
      return 'dead';
    }
    const minimum = status === 401 || status === 403 ? 300_000 : status === 429 ? retryAfter(retryHeader, at) : 0;
    return retry(reason, minimum);
  };
}
