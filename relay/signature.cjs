const { createHash, createHmac } = require('node:crypto');

const EVENT_PATH = '/telegram/ingest/events';
const HEARTBEAT_PATH = '/telegram/ingest/heartbeat';
const JSON_TYPE = 'application/json';

function signRequest(secret, { timestamp, method, path, botId, contentType, extension = '', body, bodySha256 }) {
  const checksum = bodySha256 ?? createHash('sha256').update(body).digest('hex');
  const canonical = [timestamp, method, path, botId, contentType, extension, checksum].join('\n');
  return createHmac('sha256', Buffer.from(secret, 'hex')).update(canonical).digest('hex');
}

module.exports = { EVENT_PATH, HEARTBEAT_PATH, JSON_TYPE, signRequest };
