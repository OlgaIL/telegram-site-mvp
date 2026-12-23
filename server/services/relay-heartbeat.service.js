const MINUTE = 60_000;
const dates = ['last_poll_ok_at', 'last_update_at', 'last_backup_ok_at'];
const counters = ['queue_depth', 'oldest_undelivered_age_sec', 'media_pending', 'oldest_media_age_sec', 'dead_letters'];

function parseDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(value) ? Date.parse(value) : NaN;
}

function validHeartbeat(payload, botId, now) {
  if (payload?.bot_id !== botId) return false;
  const sent = parseDate(payload.sent_at);
  return Number.isFinite(sent) && Math.abs(now - sent) <= MINUTE &&
    counters.every(key => Number.isSafeInteger(payload[key]) && payload[key] >= 0) &&
    dates.every(key => payload[key] === null || parseDate(payload[key]) <= Math.min(sent, now) + MINUTE) &&
    typeof payload.relay_version === 'string' && /^[A-Za-z0-9._+-]{1,64}$/.test(payload.relay_version);
}

function relayHealthy({ received_at, payload }, now) {
  const fresh = (at, limit) => now - at < limit && at <= now + MINUTE;
  return fresh(new Date(received_at).getTime(), 3 * MINUTE) && fresh(parseDate(payload.last_poll_ok_at), 3 * MINUTE) &&
    fresh(parseDate(payload.last_backup_ok_at), 26 * 60 * MINUTE) && payload.dead_letters === 0 &&
    payload.oldest_undelivered_age_sec < 600 && payload.oldest_media_age_sec < 600;
}

module.exports = { validHeartbeat, relayHealthy };
