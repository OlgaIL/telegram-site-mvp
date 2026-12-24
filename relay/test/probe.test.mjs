import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createTelegram, poll, measure } from '../probe.mjs';

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'relay-probe-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls = [];
  const api = {
    async call(method, payload) {
      calls.push([method, payload]);
      if (method === 'getMe') return { id: 123, username: 'Tg4you_local_test_bot' };
      if (method === 'getWebhookInfo') return { url: '' };
      if (method === 'getUpdates') return [{ update_id: 7, channel_post: { message_id: 4, chat: { id: -1001 }, text: 'private text' } }];
      throw new Error('Unexpected method');
    },
  };
  return { directory, api, calls };
}

test('main bot is refused before webhook checks and polling', async t => {
  const { directory, calls, api } = await fixture(t);
  api.call = async method => { calls.push(method); return { id: 2, username: 'Test_site_mvp_bot' }; };
  await assert.rejects(poll(api, { directory }), /Разрешён только/);
  assert.deepEqual(calls, ['getMe']);
});

test('installed webhook is not deleted and getUpdates is not called', async t => {
  const { directory, calls, api } = await fixture(t);
  const call = api.call;
  api.call = async (method, data) => method === 'getWebhookInfo' ? { url: 'https://example.com/webhook' } : call(method, data);
  await assert.rejects(poll(api, { directory }), /установлен webhook/);
  assert.equal(calls.some(([method]) => method === 'getUpdates' || method === 'deleteWebhook'), false);
});

test('raw batch is on disk before the next offset acknowledges it', async t => {
  const { directory, calls, api } = await fixture(t);
  const call = api.call;
  api.call = async (method, data) => {
    if (method === 'getUpdates' && data.offset === 8) {
      assert.equal(JSON.parse((await readFile(path.join(directory, 'updates.jsonl'), 'utf8')).trim()).update.update_id, 7);
      assert.equal(JSON.parse(await readFile(path.join(directory, 'checkpoint.json'))).offset, 8);
      calls.push([method, data]);
      return [];
    }
    return call(method, data);
  };
  const logs = [];
  await poll(api, { directory, maxBatches: 2, log: value => logs.push(value) });
  assert.equal(calls.find(([method]) => method === 'getUpdates')[1].offset, undefined);
  assert.equal(logs.some(line => line.includes('private text')), false);
});

test('another bot checkpoint or corrupt checkpoint stops before polling', async t => {
  const { directory, calls, api } = await fixture(t);
  for (const state of [JSON.stringify({ bot_id: 999, offset: 10000 }), 'broken']) {
    await writeFile(path.join(directory, 'checkpoint.json'), state);
    await assert.rejects(poll(api, { directory }), /повреждена или принадлежит другому боту/);
  }
  assert.equal(calls.some(([method]) => method === 'getUpdates'), false);
});

test('download failure leaves batch unacknowledged for retry', async t => {
  const { directory, api } = await fixture(t);
  const call = api.call;
  api.call = async (method, data) => method === 'getUpdates'
    ? [{ update_id: 9, channel_post: { photo: [{ file_id: 'f', file_unique_id: 'safe', width: 2, height: 2 }] } }]
    : method === 'getFile' ? { file_path: 'photos/a.jpg' } : call(method, data);
  api.download = async () => { throw new Error('offline'); };
  await assert.rejects(poll(api, { directory, maxBatches: 1 }), /offline/);
  await assert.rejects(readFile(path.join(directory, 'checkpoint.json')), { code: 'ENOENT' });
  assert.equal(JSON.parse((await readFile(path.join(directory, 'updates.jsonl'), 'utf8')).trim()).update.update_id, 9);
});

test('photo is saved before checkpoint and restart resumes saved offset', async t => {
  const { directory, api } = await fixture(t);
  const original = api.call;
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  api.call = async (method, data) => method === 'getUpdates'
    ? [{ update_id: 12, channel_post: { photo: [
      { file_id: 'small', file_unique_id: 'small', width: 1, height: 1 },
      { file_id: 'large', file_unique_id: 'large', width: 2, height: 2 },
    ] } }]
    : method === 'getFile' ? (assert.equal(data.file_id, 'large'), { file_path: 'photos/a.jpg' }) : original(method, data);
  api.download = async () => bytes;
  await poll(api, { directory, maxBatches: 1, log: () => {} });
  assert.deepEqual(await readFile(path.join(directory, 'large.jpg')), bytes);
  api.call = async (method, data) => {
    if (method === 'getUpdates') { assert.equal(data.offset, 13); return []; }
    return original(method, data);
  };
  await poll(api, { directory, maxBatches: 1, log: () => {} });
});

test('path traversal and oversized photos are refused', async () => {
  const api = createTelegram('123:fake', { fetcher: async () => new Response(Buffer.alloc(10 * 1024 * 1024 + 1)) });
  await assert.rejects(api.download('../secret'), /Некорректный путь/);
  await assert.rejects(api.download('photos/huge.jpg'), /превышает/);
});

test('fetch errors and Telegram descriptions never expose bot token', async () => {
  const token = '123:fake_secret';
  const api = createTelegram(token, { fetcher: async () => { throw new Error(`https://api.telegram.org/bot${token}/getMe`); } });
  await assert.rejects(api.call('getMe'), error => !error.message.includes(token));
  const refused = createTelegram(token, { fetcher: async () => new Response(JSON.stringify({ ok: false, description: token, error_code: 401 }), { status: 401 }) });
  await assert.rejects(refused.call('getMe'), error => error.message.includes('401') && !error.message.includes(token));
  assert.throws(() => createTelegram(token, { base: 'https://evil.example' }), /Недопустимый/);
});

test('measurement counts actual successful checks and does not log errors', async () => {
  let n = 0;
  const logs = [];
  const result = await measure(async () => { if (++n === 2) throw new Error('secret'); }, { count: 3, wait: async () => {}, log: line => logs.push(line) });
  assert.equal(result.success, 2);
  assert.equal(result.total, 3);
  assert.equal(logs.some(line => line.includes('secret')), false);
});
