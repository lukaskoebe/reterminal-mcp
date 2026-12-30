import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

let api, child, dir, n = 0;
const seen = [];
const waiting = new Map();
const answers = {
  'GET /api/v2/user/device/list': [{ id: 7, device_name: 'Desk', mac_address: 'aa:bb' }],
  'GET /api/v1/user/device/iot_data/7': { battery: { level: 88 } },
  'POST /api/v1/oss/file/upload': { file_url: 'https://img.example/1.png' },
  'POST /api/v2/user/playlist': { id: 11 },
  'POST /api/v2/user/page': { ids: [22] },
};

const rpc = (method, params) => new Promise((ok) => {
  waiting.set(++n, ok);
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n');
});
const call = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result;
const png = (w, h) => {
  const b = Buffer.alloc(40);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(b);
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
};

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'reterminal-'));
  api = http.createServer(async (req, res) => {
    const parts = [];
    for await (const c of req) parts.push(c);
    const raw = Buffer.concat(parts).toString('latin1');
    const json = req.headers['content-type'] === 'application/json';
    const k = `${req.method} ${req.url}`;
    seen.push({ k, key: req.headers['api-key'], body: json ? JSON.parse(raw) : raw });
    res.end(JSON.stringify(req.url.includes('999') ? { code: 9003, message: 'bad key' } : { code: 0, result: answers[k] ?? null }));
  });
  await new Promise((ok) => api.listen(0, '127.0.0.1', ok));
  child = spawn(process.execPath, ['server.mjs'], {
    env: { PATH: process.env.PATH, HMI_API_KEY: ' sk_test ', HMI_API_BASE: `http://127.0.0.1:${api.address().port}` },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  readline.createInterface({ input: child.stdout }).on('line', (l) => {
    const m = JSON.parse(l);
    waiting.get(m.id)?.(m);
  });
});
after(() => { child.kill(); api.close(); });

test('initialize and list', async () => {
  const i = await rpc('initialize', { protocolVersion: '2025-06-18' });
  assert.equal(i.result.protocolVersion, '2025-06-18');
  const { tools } = (await rpc('tools/list')).result;
  assert.equal(tools.length, 12);
  assert.ok(tools.every((t) => t.inputSchema.type === 'object' && t.description));
  assert.equal((await rpc('nope')).error.code, -32601);
});

test('status picks the only device and sends the trimmed key', async () => {
  const r = await call('get_device_status', {});
  assert.equal(r.structuredContent.status.battery.level, 88);
  assert.equal(seen.at(-1).key, 'sk_test');
});

test('show_image makes a playlist and sends it', async () => {
  const f = path.join(dir, 'a.png');
  await writeFile(f, png(800, 480));
  seen.length = 0;
  const r = await call('show_image', { file: f, name: 'Home' });
  assert.equal(r.isError, undefined, r.content[0].text);
  assert.deepEqual([r.structuredContent.playlist_id, r.structuredContent.page_id], [11, 22]);
  const [page] = seen.find((s) => s.k === 'POST /api/v2/user/page').body.pages;
  assert.deepEqual([page.type, page.dither, page.resolution], ['img', 3, '800x480']);
  assert.deepEqual(seen.at(-1), { k: 'POST /api/v2/user/device/down_link', key: 'sk_test', body: { mac_address: 'aa:bb', type: 1, playlist_id: 11 } });
});

test('show_image replaces a page without new ones', async () => {
  seen.length = 0;
  const r = await call('show_image', { file: path.join(dir, 'a.png'), page_id: 22, playlist_id: 11 });
  assert.equal(r.isError, undefined);
  const put = seen.find((s) => s.k.startsWith('PUT')).body;
  assert.deepEqual([put.id, put.type, put.dither, put.data], [22, 'img', 3, 'https://img.example/1.png']);
  const pages = 'GET /api/v2/user/playlist/pages?playlist_id=11';
  assert.deepEqual(seen.map((s) => s.k), ['GET /api/v2/user/device/list', 'POST /api/v1/oss/file/upload', 'PUT /api/v2/user/page',
    pages, 'POST /api/v2/user/playlist/upsert_pages', 'POST /api/v2/user/device/down_link']);
});

test('show_image with replace_pages leaves only the new page in the playlist', async () => {
  seen.length = 0;
  const r = await call('show_image', { file: path.join(dir, 'a.png'), playlist_id: 33, replace_pages: true });
  assert.equal(r.isError, undefined, r.content[0].text);
  const upserts = seen.filter((s) => s.k.endsWith('upsert_pages')).map((s) => s.body.pages);
  assert.deepEqual(upserts, [[{ id: 22, sort: 0 }]]);
  assert.match((await call('show_image', { file: path.join(dir, 'a.png'), replace_pages: true })).content[0].text, /needs playlist_id/);
});

test('show_image adds a page to a playlist and sends the whole list from sort 0', async () => {
  const url = 'GET /api/v2/user/playlist/pages?playlist_id=33';
  answers[url] = { pages: [{ id: 902, source_page_id: 2, sort: 4 }, { id: 901, source_page_id: 1, sort: 3 }] };
  seen.length = 0;
  const r = await call('show_image', { file: path.join(dir, 'a.png'), playlist_id: 33 });
  assert.equal(r.isError, undefined, r.content[0].text);
  assert.deepEqual([r.structuredContent.playlist_id, r.structuredContent.page_id], [33, 22]);
  assert.ok(!seen.some((s) => s.k === 'POST /api/v2/user/playlist'));
  const upserts = seen.filter((s) => s.k.endsWith('upsert_pages')).map((s) => s.body.pages);
  assert.deepEqual(upserts, [[{ id: 1, sort: 0 }, { id: 2, sort: 1 }, { id: 22, sort: 2 }]]);
  delete answers[url];
});

test('refuses other sizes and files that are no image, and uploads nothing', async () => {
  const small = path.join(dir, 's.png'), text = path.join(dir, 't.png');
  await writeFile(small, png(100, 100));
  await writeFile(text, 'HMI_API_KEY=secret');
  seen.length = 0;
  assert.match((await call('show_image', { file: small })).content[0].text, /100x100/);
  assert.match((await call('show_image', { file: text })).content[0].text, /not a PNG/);
  assert.match((await call('show_image', { file: path.join(dir, 'none') })).content[0].text, /studio mcp put/);
  assert.equal(seen.length, 0);
});

test('push_data, refresh and errors', async () => {
  await call('push_data', { data: { temp: 21.5 } });
  assert.deepEqual(seen.at(-1).body, { device_id: 7, data: { temp: 21.5 } });
  await call('set_refresh_interval', { minutes: 30 });
  assert.equal(seen.at(-1).body.refresh_interval, 1800);
  assert.equal((await call('set_refresh_interval', { minutes: 0 })).isError, true);
  assert.equal((await call('delete_page', { page_id: '22' })).isError, true);
  assert.match((await call('list_playlist_pages', { playlist_id: 999 })).content[0].text, /check HMI_API_KEY/);
  assert.match((await call('push_data', { device_id: 8, data: { a: 1 } })).content[0].text, /No device 8/);
});
