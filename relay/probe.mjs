import { open, mkdir, readFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const TEST_BOT = 'tg4you_local_test_bot';
const MAX_PHOTO = 10 * 1024 * 1024;

export function createTelegram(token, { base = 'https://api.telegram.org', fetcher = fetch, signal } = {}) {
  if (!token || !/^\d+:[A-Za-z0-9_-]+$/.test(token)) throw new Error('Задайте BOT_TOKEN тестового бота.');
  const origin = new URL(base);
  if (origin.origin !== 'https://api.telegram.org' && !(['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) && origin.protocol === 'http:')) {
    throw new Error('Недопустимый адрес Telegram.');
  }
  async function request(url, options = {}, timeout = 10_000) {
    try {
      const deadline = AbortSignal.timeout(timeout);
      return await fetcher(url, { ...options, redirect: 'error', signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
    } catch {
      // Never print fetch errors: they may contain a URL with the bot token.
      throw new Error('Сетевая ошибка или таймаут Telegram.');
    }
  }
  return {
    async call(method, payload = {}) {
      const response = await request(`${origin.origin}/bot${token}/${method}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
      }, method === 'getUpdates' ? 65_000 : 10_000);
      let json;
      try { json = await response.json(); } catch { throw new Error('Некорректный ответ Telegram.'); }
      if (!response.ok || !json.ok) throw new Error(`Отказ Telegram (${Number(json.error_code) || response.status}).`);
      return json.result;
    },
    async download(filePath) {
      if (typeof filePath !== 'string' || !/^[A-Za-z0-9_./-]+$/.test(filePath) || filePath.startsWith('/') || filePath.split('/').includes('..')) {
        throw new Error('Некорректный путь фото.');
      }
      const response = await request(`${origin.origin}/file/bot${token}/${filePath}`, {}, 30_000);
      if (!response.ok || !response.body) throw new Error('Не удалось скачать фото.');
      const chunks = [];
      let size = 0;
      try {
        for await (const chunk of response.body) {
          size += chunk.length;
          if (size > MAX_PHOTO) throw new Error('limit');
          chunks.push(chunk);
        }
      } catch { throw new Error('Фото не скачано полностью или превышает 10 МиБ.'); }
      return Buffer.concat(chunks);
    },
  };
}

export async function verifyTestBot(api) {
  const me = await api.call('getMe');
  if (typeof me?.username !== 'string' || me.username.toLowerCase() !== TEST_BOT || !Number.isSafeInteger(me.id)) {
    throw new Error(`Разрешён только @${TEST_BOT}. Опрос не запущен.`);
  }
  return me;
}

async function atomicWrite(filename, bytes) {
  const tmp = `${filename}.tmp`;
  const file = await open(tmp, 'w', 0o600);
  try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
  await rename(tmp, filename);
  // Linux receiver: persist the rename as well as file contents.
  if (process.platform !== 'win32') {
    const directory = await open(path.dirname(filename), 'r');
    try { await directory.sync(); } finally { await directory.close(); }
  }
}

export async function poll(api, { directory, maxBatches = Infinity, log = console.log, signal } = {}) {
  const me = await verifyTestBot(api);
  const webhook = await api.call('getWebhookInfo');
  if (webhook.url) throw new Error('У тестового бота установлен webhook. Пробник не меняет его; сначала согласуйте снятие.');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const checkpoint = path.join(directory, 'checkpoint.json');
  let offset;
  try {
    const state = JSON.parse(await readFile(checkpoint, 'utf8'));
    if (state.bot_id !== me.id || !Number.isSafeInteger(state.offset) || state.offset < 0) throw new Error('invalid');
    offset = state.offset;
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Позиция чтения повреждена или принадлежит другому боту. Опрос остановлен.');
  }
  for (let batch = 0; batch < maxBatches && !signal?.aborted; batch++) {
    const updates = await api.call('getUpdates', {
      ...(offset === undefined ? {} : { offset }), timeout: 50,
      allowed_updates: ['channel_post', 'edited_channel_post'],
    });
    if (!Array.isArray(updates) || updates.some(u => !Number.isSafeInteger(u.update_id) || u.update_id < 0)) {
      throw new Error('Некорректная пачка событий; позиция чтения сохранена без изменений.');
    }
    if (!updates.length) continue;
    const journal = await open(path.join(directory, 'updates.jsonl'), 'a', 0o600);
    try {
      await journal.writeFile(updates.map(update => JSON.stringify({ bot_id: me.id, update })).join('\n') + '\n');
      await journal.sync();
    } finally { await journal.close(); }
    for (const update of updates) {
      const post = update.channel_post || update.edited_channel_post;
      if (!post) continue;
      const photo = post.photo?.reduce((a, b) => (b.width * b.height > a.width * a.height ? b : a));
      if (photo) {
        if (!/^[A-Za-z0-9_-]+$/.test(photo.file_unique_id || '')) throw new Error('Некорректный идентификатор фото.');
        const info = await api.call('getFile', { file_id: photo.file_id });
        const bytes = await api.download(info.file_path);
        await atomicWrite(path.join(directory, `${photo.file_unique_id}.jpg`), bytes);
      }
      log(JSON.stringify({ type: update.edited_channel_post ? 'edited_channel_post' : 'channel_post', update_id: update.update_id, chat_id: post.chat?.id, message_id: post.message_id, photo: Boolean(photo) }));
    }
    offset = Math.max(...updates.map(u => u.update_id)) + 1;
    await atomicWrite(checkpoint, JSON.stringify({ bot_id: me.id, offset }));
  }
}

export async function measure(check, { count = 60, interval = 60_000, log = console.log, wait = delay } = {}) {
  const times = [];
  for (let i = 0; i < count; i++) {
    const start = performance.now();
    let ok = false;
    try { await check(); ok = true; } catch { /* Only structured status is logged. */ }
    const ms = Math.round(performance.now() - start);
    if (ok) times.push(ms);
    log(JSON.stringify({ sample: i + 1, ok, ms }));
    if (i + 1 < count) await wait(interval);
  }
  times.sort((a, b) => a - b);
  const summary = { total: count, success: times.length, percent: 100 * times.length / count, median_ms: times.length ? times[Math.floor(times.length / 2)] : null };
  log(JSON.stringify(summary));
  return summary;
}

async function main() {
  const mode = process.argv[2];
  if (mode === 'site') {
    const result = await measure(async () => {
      const start = performance.now();
      const response = await fetch('https://tg4you.ru/health', { redirect: 'error', signal: AbortSignal.timeout(10_000) });
      if (!response.ok || (await response.json()).status !== 'ok' || performance.now() - start >= 2000) throw new Error('site');
    }, { count: 1440 });
    if (result.percent < 99) process.exitCode = 1;
    return;
  }
  if (!['reach', 'poll'].includes(mode)) throw new Error('Запуск: node probe.mjs reach | site | poll');
  const api = createTelegram(process.env.BOT_TOKEN);
  await verifyTestBot(api);
  if (mode === 'reach') {
    const result = await measure(() => verifyTestBot(api));
    if (result.percent < 99) process.exitCode = 1;
  } else {
    await poll(api, { directory: path.resolve(process.env.PROBE_DATA_DIR || './probe-data') });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
