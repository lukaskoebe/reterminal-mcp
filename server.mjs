#!/usr/bin/env node
// An MCP server (stdio, no dependencies) for Seeed reTerminal E displays, through the SenseCraft
// HMI API. Seeed doesn't document that API: the calls follow Seeed's own reterminal_skill and
// the SenseCraft HMI web app.
import { open } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';

const VERSION = '0.3.0';
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_IMAGE = 10 * 1024 * 1024;
const TIMEOUT = 60_000;

const key = (process.env.HMI_API_KEY || '').trim();
const base = (process.env.HMI_API_BASE || 'https://sensecraft-hmi-api.seeed.cc').trim().replace(/\/+$/, '');
const defaultDevice = (process.env.HMI_DEVICE_ID || '').trim();
const width = Number(process.env.HMI_WIDTH || 800);
const height = Number(process.env.HMI_HEIGHT || 480);
// How SenseCraft maps an image to the display's inks: 0 is black and white, 3 the six colours of
// the E1002 and E1004, 4 the E1001's four greys, 5 the E1003's sixteen.
const dither = Number(process.env.HMI_DITHER || 3);

async function api(method, endpoint, body) {
  if (!key) throw new Error('HMI_API_KEY is not set. Copy it from the account settings of SenseCraft HMI.');
  const init = { method, headers: { 'api-key': key }, signal: AbortSignal.timeout(TIMEOUT) };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(base + endpoint, init);
  const text = await res.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`${method} ${endpoint}: HTTP ${res.status}, not JSON: ${text.slice(0, 200)}`);
  }
  // The API answers errors with HTTP 200 and a code of its own.
  const { code } = payload;
  if (!res.ok || (code !== undefined && code !== 0 && code !== 200)) {
    const hint = code === 9003 || code === 401 ? ' (check HMI_API_KEY)' : '';
    throw new Error(`${method} ${endpoint}: ${payload.message || payload.msg || 'failed'}, code ${code ?? res.status}${hint}`);
  }
  return payload.result ?? null;
}

const query = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined)).toString();
const pick = (o, ...keys) => keys.map((k) => k.split('.').reduce((v, p) => v?.[p], o)).find((v) => v != null && v !== '');

async function devices() {
  const r = await api('GET', '/api/v2/user/device/list');
  const list = Array.isArray(r) ? r : r?.list || r?.devices || r?.items || [];
  return list.map((d) => ({
    id: d.id,
    name: d.device_name || d.name,
    mac_address: d.mac_address || d.macAddress,
    online_status: d.online_status,
  }));
}

// device is the one with the ID, else HMI_DEVICE_ID's, else the account's only one.
async function device(id) {
  const all = await devices();
  const want = id ?? (defaultDevice || undefined);
  if (want !== undefined) {
    const d = all.find((d) => String(d.id) === String(want));
    if (!d) throw new Error(`No device ${want}. The account has: ${JSON.stringify(all)}`);
    return d;
  }
  if (all.length === 1) return all[0];
  throw new Error(all.length ? `Several devices, give device_id: ${JSON.stringify(all)}` : 'No device is bound to this account yet. Pair it in SenseCraft HMI first.');
}

// imageInfo reads type and size from a PNG's or JPEG's header; anything else is refused, so the
// tool can't be used to upload other files of this machine.
export function imageInfo(b) {
  if (b.length > 24 && b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    return { type: 'image/png', ext: 'png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    for (let i = 2; i + 9 < b.length && b[i] === 0xff; ) {
      const m = b[i + 1];
      if (m === 0xff) { i += 1; continue; }
      if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m))
        return { type: 'image/jpeg', ext: 'jpg', width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
      i += 2 + b.readUInt16BE(i + 2);
    }
  }
  return null;
}

async function readImage(file) {
  const f = await open(file).catch((e) => {
    throw new Error(`Can't read ${file} on the MCP server's machine (${e.code}). In Sandbox Studio, copy it over first with: studio mcp put <server> <file>`);
  });
  try {
    const st = await f.stat();
    if (!st.isFile()) throw new Error(`${file} is not a file`);
    if (st.size > MAX_IMAGE) throw new Error(`${file} is larger than 10 MiB`);
    const data = await f.readFile();
    const info = imageInfo(data);
    if (!info) throw new Error(`${file} is not a PNG or JPEG image`);
    if (info.width !== width || info.height !== height)
      throw new Error(`${file} is ${info.width}x${info.height}; the display needs ${width}x${height}`);
    return { data, info };
  } finally {
    await f.close();
  }
}

// The pages a playlist shows, by the ID of the page each was made from, in their order. The playlist
// holds a snapshot of every page, with an ID of its own.
async function playlistPages(playlist_id) {
  const r = await api('GET', `/api/v2/user/playlist/pages?${query({ playlist_id })}`);
  return (r?.pages || []).map((p, i) => ({ id: p.source_page_id ?? p.id, sort: p.sort ?? i }));
}

const upsert = (playlist_id, pages) => api('POST', '/api/v2/user/playlist/upsert_pages', { playlist_id, pages });

// attach puts one page into a playlist, or takes its snapshot anew, and keeps the others.
// upsert_pages takes the whole list: it refuses one whose first page doesn't have sort 0.
async function attach(playlist_id, page_id) {
  const ids = (await playlistPages(playlist_id)).sort((a, b) => a.sort - b.sort).map((p) => p.id);
  if (!ids.some((id) => String(id) === String(page_id))) ids.push(page_id);
  await upsert(playlist_id, ids.map((id, sort) => ({ id, sort })));
}

async function showImage({ file, name, page_id, playlist_id, replace_pages, device_id }) {
  if (replace_pages && (playlist_id === undefined || page_id !== undefined))
    throw new Error('replace_pages needs playlist_id and no page_id: the image becomes a new page.');
  if (page_id !== undefined && playlist_id === undefined)
    throw new Error('Give playlist_id with page_id, both from an earlier show_image.');
  const { data, info } = await readImage(file);
  const d = await device(device_id);
  const form = new FormData();
  form.set('file', new Blob([data], { type: info.type }), `image.${info.ext}`);
  const up = await api('POST', '/api/v1/oss/file/upload', form);
  const url = pick(up, 'file_url', 'url', 'image_url', 'data.file_url', 'data.url');
  if (!url) throw new Error('The upload answered no URL');
  const done = { device_id: d.id, playlist_id, page_id, image_url: url };
  const title = name || path.basename(file);
  const page = { type: 'img', name: title, data: url, dither, thumbnail: url, resolution: `${width}x${height}` };
  try {
    if (page_id !== undefined) {
      const r = await api('PUT', '/api/v2/user/page', { id: page_id, ...page });
      done.page_id = pick(r, 'id') ?? page_id;
    } else {
      if (playlist_id === undefined) {
        const pl = await api('POST', '/api/v2/user/playlist', { name: title, mac_address: d.mac_address });
        done.playlist_id = pick(pl, 'id', 'playlist_id');
        if (done.playlist_id === undefined) throw new Error('The API answered no playlist ID');
      }
      const pg = await api('POST', '/api/v2/user/page', {
        pages: [page],
        mac_address: d.mac_address,
      });
      done.page_id = pick(pg, 'ids.0', 'id', 'page_id');
      if (done.page_id === undefined) throw new Error('The API answered no page ID');
    }
    // A playlist keeps its own snapshot of each page, taken when the page is first put in. So new
    // content needs a new page, and a list of only that one takes the old snapshots out.
    if (replace_pages) await upsert(done.playlist_id, [{ id: done.page_id, sort: 0 }]);
    else await attach(done.playlist_id, done.page_id);
    await api('POST', '/api/v2/user/device/down_link', { mac_address: d.mac_address, type: 1, playlist_id: done.playlist_id });
  } catch (e) {
    throw new Error(`${e.message}. Done so far: ${JSON.stringify(done)}`);
  }
  return { ...done, note: 'Sent. A sleeping display shows it when it next wakes: at its refresh interval, or at once with its refresh button.' };
}

const int = (description) => ({ type: 'integer', minimum: 1, description });
const dev = { device_id: int('Device ID from list_devices. Left out: the default or only device.') };
const read = { readOnlyHint: true, openWorldHint: true };
const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
const destroy = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };

const tools = [
  {
    name: 'list_devices', annotations: read, properties: {},
    description: 'List the displays of the SenseCraft HMI account.',
    run: async () => ({ devices: await devices() }),
  },
  {
    name: 'get_device_status', annotations: read, properties: dev,
    description: "A display's latest report: battery, temperature, humidity, refresh interval, sleep state.",
    run: async (a) => {
      const d = await device(a.device_id);
      return { device: d, status: await api('GET', `/api/v1/user/device/iot_data/${d.id}`) };
    },
  },
  {
    name: 'list_playlists', annotations: read, properties: { page: int('Page of the list, from 1') },
    description: 'List the playlists of the account, 20 a page. A display shows one playlist, which has one or more pages.',
    run: async (a) => ({ playlists: await api('GET', `/api/v2/user/playlist?${query({ page: a.page ?? 1, page_size: 20 })}`) }),
  },
  {
    name: 'list_playlist_pages', annotations: read, properties: { playlist_id: int('Playlist ID') }, required: ['playlist_id'],
    description: 'List the pages of a playlist.',
    run: async (a) => ({ playlist: await api('GET', `/api/v2/user/playlist/pages?${query({ playlist_id: a.playlist_id })}`) }),
  },
  {
    name: 'list_pages', annotations: read, properties: { page: int('Page of the list, from 1') },
    description: 'List the pages (images, canvas designs, web pages) of the account, 20 at a time.',
    run: async (a) => ({ pages: await api('GET', `/api/v2/user/page?${query({ page: a.page ?? 1, page_size: 20 })}`) }),
  },
  {
    name: 'get_pushed_data', annotations: read, properties: dev,
    description: 'The values push_data last sent for a display.',
    run: async (a) => {
      const d = await device(a.device_id);
      return { device_id: d.id, data: await api('GET', `/api/v1/user/device/third_data/${d.id}`) };
    },
  },
  {
    name: 'push_data', annotations: write,
    properties: { ...dev, data: { type: 'object', minProperties: 1, description: 'Flat object of values, such as {"living_room": 21.5, "power_w": 340}' } },
    required: ['data'],
    description: 'Send live values, such as Home Assistant states, to a display. A canvas design in SenseCraft HMI whose data source is "Push to SenseCraft" shows them by key at the display\'s next refresh. They go to Seeed\'s cloud.',
    run: async (a) => {
      const d = await device(a.device_id);
      return { device_id: d.id, sent: a.data, result: await api('POST', '/api/v1/user/device/push_data', { device_id: d.id, data: a.data }) };
    },
  },
  {
    name: 'show_image', annotations: write,
    properties: {
      file: { type: 'string', minLength: 1, description: 'Path of the image on the machine of this MCP server' },
      name: { type: 'string', description: 'Name of the page and playlist' },
      page_id: int('Page to replace, from an earlier show_image; needs playlist_id'),
      playlist_id: int('Playlist that has page_id; without page_id, the image is added to it as a further page'),
      replace_pages: { type: 'boolean', description: 'With playlist_id and without page_id: the playlist then holds only this image. Use it to update a playlist a display is set to. The old pages stay in the account.' },
      ...dev,
    },
    required: ['file'],
    description: `Show a PNG or JPEG of exactly ${width}x${height} on a display, in place of what it shows. The E1002 has six colours (black, white, red, yellow, blue, green): use flat colours, large text and strong contrast. In Sandbox Studio, copy the file here first with "studio mcp put <server> <file>" and pass the path it prints. To update an image shown before, pass its page_id and playlist_id, so no new ones pile up; a playlist may keep showing the old content then, so to update what a playlist shows, pass playlist_id with replace_pages. To give a display several pages, show the first image, then the others with only its playlist_id; the display's buttons switch between them. The image is stored in Seeed's cloud, at a URL that may be readable without a login.`,
    run: showImage,
  },
  {
    name: 'send_playlist', annotations: write, properties: { playlist_id: int('Playlist ID'), ...dev }, required: ['playlist_id'],
    description: 'Make a display show an existing playlist.',
    run: async (a) => {
      const d = await device(a.device_id);
      await api('POST', '/api/v2/user/device/down_link', { mac_address: d.mac_address, type: 1, playlist_id: a.playlist_id });
      return { device_id: d.id, playlist_id: a.playlist_id, sent: true };
    },
  },
  {
    name: 'set_refresh_interval', annotations: write,
    properties: { minutes: { type: 'integer', minimum: 1, maximum: 1440, description: 'Minutes between refreshes' }, ...dev }, required: ['minutes'],
    description: 'Set how often a display wakes and refreshes. Short intervals empty the battery fast; 30 or more is sensible on battery.',
    run: async (a) => {
      const d = await device(a.device_id);
      await api('POST', '/api/v2/user/device/down_link', { mac_address: d.mac_address, type: 2, refresh_interval: a.minutes * 60 });
      return { device_id: d.id, refresh_interval_minutes: a.minutes };
    },
  },
  {
    name: 'delete_page', annotations: destroy, properties: { page_id: int('Page ID'), ...dev }, required: ['page_id'],
    description: 'Delete a page for good.',
    run: async (a) => {
      const d = await device(a.device_id);
      await api('DELETE', '/api/v2/user/page', { id: a.page_id, mac_address: d.mac_address });
      return { deleted_page_id: a.page_id };
    },
  },
  {
    name: 'delete_playlist', annotations: destroy, properties: { playlist_id: int('Playlist ID'), ...dev }, required: ['playlist_id'],
    description: 'Delete a playlist for good.',
    run: async (a) => {
      const d = await device(a.device_id);
      await api('DELETE', '/api/v2/user/playlist', { id: a.playlist_id, mac_address: d.mac_address });
      return { deleted_playlist_id: a.playlist_id };
    },
  },
];

function check(tool, args) {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) throw new Error('Arguments must be an object');
  for (const r of tool.required || []) if (args[r] === undefined) throw new Error(`Missing argument: ${r}`);
  for (const [k, v] of Object.entries(args)) {
    const s = tool.properties[k];
    if (!s) throw new Error(`Unknown argument: ${k}`);
    if (s.type === 'integer' && (!Number.isSafeInteger(v) || v < s.minimum || v > (s.maximum ?? Infinity)))
      throw new Error(`${k} must be a whole number from ${s.minimum}${s.maximum ? ` to ${s.maximum}` : ''}`);
    if (s.type === 'boolean' && typeof v !== 'boolean') throw new Error(`${k} must be true or false`);
    if (s.type === 'string' && (typeof v !== 'string' || v.length < (s.minLength ?? 0))) throw new Error(`${k} must be a text`);
    if (s.type === 'object' && (typeof v !== 'object' || v === null || Array.isArray(v) || !Object.keys(v).length)) throw new Error(`${k} must be an object with values`);
  }
}

async function handle({ method, params = {} }) {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'reterminal-mcp', version: VERSION },
      };
    case 'ping':
      return {};
    case 'tools/list':
      return {
        tools: tools.map(({ name, description, annotations, properties, required }) => ({
          name, description, annotations,
          inputSchema: { type: 'object', properties, ...(required && { required }), additionalProperties: false },
        })),
      };
    case 'tools/call': {
      const tool = tools.find((t) => t.name === params.name);
      if (!tool) throw Object.assign(new Error(`Unknown tool: ${params.name}`), { rpc: -32602 });
      try {
        const args = params.arguments ?? {};
        check(tool, args);
        const out = await tool.run(args);
        return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out };
      } catch (e) {
        return { isError: true, content: [{ type: 'text', text: e.cause?.message ? `${e.message}: ${e.cause.message}` : e.message }] };
      }
    }
    default:
      throw Object.assign(new Error(`Unknown method: ${method}`), { rpc: -32601 });
  }
}

const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return send({ id: null, error: { code: -32700, message: 'Not JSON' } });
  }
  if (msg?.id === undefined || !msg.method) return; // a notification, or an answer to nothing we asked
  try {
    send({ id: msg.id, result: await handle(msg) });
  } catch (e) {
    send({ id: msg.id, error: { code: e.rpc || -32603, message: e.message } });
  }
});
