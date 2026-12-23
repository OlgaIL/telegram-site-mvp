import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import pg from 'pg';
import ingest from '../server/routes/telegram-ingest.routes.js';

const configPath = new URL('../.relay-stage-local/settings.json', import.meta.url);
const config = JSON.parse(await readFile(configPath, 'utf8'));
if (!/^[a-f0-9]{64}$/.test(config.secret ?? '') || !/^[a-f0-9]{64}$/.test(config.dbPassword ?? '') ||
    !/^[1-9]\d+$/.test(config.botId ?? '') || config.botId === '8628518212') {
  throw new Error('Invalid settings for the isolated relay test.');
}
const connection = { host: '127.0.0.1', port: 55439, user: 'relay_stage', password: config.dbPassword, connectionTimeoutMillis: 5000 };
const admin = new pg.Client({ ...connection, database: 'postgres' });
await admin.connect();
try {
  if (!(await admin.query("select 1 from pg_database where datname = 'relay_stage'")).rowCount) {
    await admin.query('create database relay_stage');
  }
} finally { await admin.end(); }

const pool = new pg.Pool({ ...connection, database: 'relay_stage', max: 4 });
pool.on('error', error => console.error('stage database error', error.code ?? error.name));
const migrationClient = await pool.connect();
try {
  await migrationClient.query('begin');
  for (const name of ['001_create_channels.sql', '002_create_posts.sql', '010_telegram_ingest.sql', '011_relay_heartbeats.sql']) {
    await migrationClient.query(await readFile(new URL(`../server/db/migrations/${name}`, import.meta.url), 'utf8'));
  }
  await migrationClient.query('commit');
} catch (error) {
  await migrationClient.query('rollback');
  throw error;
} finally { migrationClient.release(); }

const uploads = path.resolve('.relay-stage-local/uploads/telegram');
await mkdir(uploads, { recursive: true });
const publicApp = express();
publicApp.disable('x-powered-by');
publicApp.get('/health', async (_req, res) => {
  try { await pool.query('select 1'); return res.json({ status: 'ok', stage: 'telegram-relay' }); }
  catch { return res.status(503).json({ status: 'unavailable' }); }
});
publicApp.use(ingest.createIngestRouter({
  pool, keyConfig: `stage1:${config.secret}`, botConfig: config.botId, uploadsDir: uploads,
  onError: error => console.error('stage ingest error', error.code ?? error.name),
}));
publicApp.use((_req, res) => res.sendStatus(404));

const local = express();
local.disable('x-powered-by');
local.use((req, res, next) => {
  // The inspection port is loopback-only and is never part of the tunnel.
  if ((req.get('host') ?? '') !== '127.0.0.1:3211') return res.sendStatus(403);
  if (req.get('origin') && req.get('origin') !== 'http://127.0.0.1:3211') return res.sendStatus(403);
  res.set('Cache-Control', 'no-store');
  next();
});
local.get('/posts', async (_req, res) => {
  const { rows } = await pool.query(`select telegram_message_id as message_id, text, caption, edited_at,
    media_url, media_status from posts order by id desc limit 25`);
  res.json({ posts: rows });
});
local.use('/uploads/telegram', express.static(uploads, { dotfiles: 'deny' }));

function listen(app, port) {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, '127.0.0.1');
    server.once('listening', () => resolve(server));
    server.once('error', reject);
  });
}

const publicServer = await listen(publicApp, 3210);
let localServer;
try { localServer = await listen(local, 3211); }
catch (error) { publicServer.close(); await pool.end(); throw error; }
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => {
  publicServer.close();
  localServer.close();
  await pool.end();
});
console.log('Relay stage ready: ingest 3210, local inspection 3211');
