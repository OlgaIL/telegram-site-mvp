const express = require('express');
const { timingSafeEqual } = require('node:crypto');
const { TextDecoder } = require('node:util');
const { unlink } = require('node:fs/promises');
const { EVENT_PATH, HEARTBEAT_PATH, JSON_TYPE, signRequest } = require('../../relay/signature.cjs');
const { parseEvent, saveEvent } = require('../services/relay-ingest.service');
const { stagePhoto, storePhoto, MAX_PHOTO_BYTES } = require('../services/relay-media.service');
const { validHeartbeat, relayHealthy } = require('../services/relay-heartbeat.service');

function createIngestRouter({ pool, keyConfig, botConfig, uploadsDir, now = Date.now, onError = () => {} }) {
  const keys = new Map();
  const entries = keyConfig ? keyConfig.split(',') : [];
  if (entries.length <= 2 && entries.every(entry => /^[A-Za-z0-9_-]{1,32}:[a-f0-9]{64}$/i.test(entry))) {
    for (const entry of entries) {
      const [id, key] = entry.split(':');
      keys.set(id, key);
    }
    if (keys.size !== entries.length) keys.clear();
  }
  const botIds = new Set((botConfig || '').split(',').map(value => value.trim()).filter(value => /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))));
  const rawJson = express.raw({ type: JSON_TYPE, limit: 1024 * 1024, inflate: false });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const router = express.Router();

  function authorize(req, res, next) {
    if (!keys.size || !botIds.size) return res.sendStatus(503);
    if (![undefined, 'identity'].includes(req.get('content-encoding'))) return res.sendStatus(415);
    const timestamp = req.get('x-relay-timestamp');
    const botId = req.get('x-relay-bot-id');
    const key = keys.get(req.get('x-relay-key-id'));
    const signature = req.get('x-relay-signature');
    if (!key || !/^[1-9][0-9]{0,15}$/.test(timestamp ?? '') ||
        Math.abs(Math.floor(now() / 1000) - Number(timestamp)) > 300 || !/^[a-f0-9]{64}$/.test(signature ?? '')) return res.sendStatus(401);
    if (!botIds.has(botId)) return res.sendStatus(403);
    res.locals.auth = { timestamp, botId, key, signature };
    return next();
  }

  function signed(req, res, input) {
    const { timestamp, botId, key, signature } = res.locals.auth;
    const want = signRequest(key, { timestamp, botId, method: req.method, path: req.originalUrl, ...input });
    return timingSafeEqual(Buffer.from(want, 'hex'), Buffer.from(signature, 'hex'));
  }

  function signedJson(path) {
    return [authorize, (req, res, next) => {
      if (req.originalUrl !== path) return res.sendStatus(400);
      if (req.get('content-type') !== JSON_TYPE) return res.sendStatus(415);
      return rawJson(req, res, error => error ? res.sendStatus(error.status === 413 ? 413 : 400) : next());
    }, (req, res, next) => {
      const body = req.body;
      if (!Buffer.isBuffer(body)) return res.sendStatus(400);
      if (!signed(req, res, { contentType: JSON_TYPE, body })) return res.sendStatus(401);
      try { req.body = JSON.parse(decoder.decode(body)); } catch { return res.sendStatus(400); }
      return next();
    }];
  }

  router.post(EVENT_PATH, signedJson(EVENT_PATH), async (req, res) => {
    const event = parseEvent(req.body, Number(res.locals.auth.botId));
    if (!event) return res.sendStatus(422);
    try {
      const status = await saveEvent(pool, event);
      return res.status(status === 'conflict' ? 409 : 200).json({ status });
    } catch (error) {
      onError(error);
      return res.sendStatus(500);
    }
  });

  router.post(HEARTBEAT_PATH, signedJson(HEARTBEAT_PATH), async (req, res) => {
    const at = now();
    const botId = Number(res.locals.auth.botId);
    if (!validHeartbeat(req.body, botId, at)) return res.sendStatus(422);
    try {
      await pool.query(`insert into relay_heartbeats (bot_id, received_at, sent_at, payload) values ($1,$2,$3,$4)
        on conflict (bot_id) do update set received_at=excluded.received_at, sent_at=excluded.sent_at, payload=excluded.payload
        where relay_heartbeats.sent_at < excluded.sent_at`, [botId, new Date(at), req.body.sent_at, JSON.stringify(req.body)]);
      return res.json({ status: 'stored' });
    } catch (error) {
      onError(error);
      return res.sendStatus(500);
    }
  });

  router.get('/telegram/ingest/health', async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    const degraded = () => res.status(503).json({ status: 'degraded' });
    if (!keys.size || !botIds.size) return degraded();
    try {
      const { rows } = await pool.query('select received_at, payload from relay_heartbeats where bot_id = any($1::bigint[])', [[...botIds]]);
      if (rows.length === botIds.size && rows.every(row => relayHealthy(row, now()))) return res.json({ status: 'ok' });
    } catch (error) { onError(error); }
    return degraded();
  });
  router.put('/telegram/ingest/media/:uniqueId', authorize, async (req, res) => {
    if (!uploadsDir) return res.sendStatus(503);
    const { uniqueId } = req.params;
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(uniqueId) || req.originalUrl !== `/telegram/ingest/media/${uniqueId}`) return res.sendStatus(400);
    if (req.get('content-type') !== 'image/jpeg' || req.get('x-relay-file-ext') !== '.jpg') return res.sendStatus(415);
    if (Number(req.get('content-length')) > MAX_PHOTO_BYTES) return res.sendStatus(413);
    let staging;
    try {
      staging = await stagePhoto(req, uploadsDir);
      if (staging.error) return res.sendStatus(staging.error);
      if (!signed(req, res, { contentType: 'image/jpeg', extension: '.jpg', bodySha256: staging.sha256 })) return res.sendStatus(401);
      const status = await storePhoto(pool, uploadsDir, res.locals.auth.botId, uniqueId, staging);
      return res.status(status === 'conflict' ? 409 : 200).json({ status });
    } catch (error) {
      onError(error);
      return res.sendStatus(500);
    } finally {
      if (staging?.filename) await unlink(staging.filename).catch(error => { if (error.code !== 'ENOENT') onError(error); });
    }
  });
  return router;
}

module.exports = { createIngestRouter };
