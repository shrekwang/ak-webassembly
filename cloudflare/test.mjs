import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {test} from 'node:test';
import {setImmediate} from 'node:timers/promises';
import {Miniflare, convertV4MiniflareOptions} from 'miniflare';
import {files} from '../relay/policy.mjs';
import {bridge, routes} from './tunnel.mjs';

const output = '.cloudflare/output/v1/workers/default';
const config = JSON.parse(readFileSync(`${output}/worker.config.json`));

test('only browser files and public roots are static assets', () => {
  assert.deepEqual(readdirSync(`${output}/assets`, {recursive: true}).sort(), ['sdk', ...files, 'roots.pem'].sort());
  assert.deepEqual(readdirSync(`${output}/bundle`), ['worker.js']);
  assert.equal(config.assets.runWorkerFirst, true);
  assert.equal(config.previewUrls, false);
});

test('built Worker serves public assets and only accepts same-origin WebSocket upgrades', async t => {
  const origin = 'https://chat.example.com';
  const mf = new Miniflare(await convertV4MiniflareOptions({
    cf: false, modules: true, scriptPath: `${output}/bundle/worker.js`,
    compatibilityDate: config.compatibilityDate,
    assets: {directory: `${output}/assets`, binding: 'ASSETS',
      routerConfig: {has_user_worker: true, invoke_user_worker_ahead_of_assets: true},
      assetConfig: {html_handling: 'none'}},
  }));
  t.after(() => mf.dispose());
  const get = (path, headers = {}) => mf.dispatchFetch(origin + path, {headers});
  const upgrade = {Origin: origin, Upgrade: 'websocket'};
  for (const name of ['', ...files, 'roots.pem', 'routes.json']) {
    const res = await get('/' + name);
    assert.equal(res.status, 200, name);
    assert.equal(res.headers.get('Cross-Origin-Opener-Policy'), 'same-origin');
    assert.equal(res.headers.get('Cross-Origin-Embedder-Policy'), 'require-corp');
    assert.equal(res.headers.get('Cross-Origin-Resource-Policy'), 'same-origin');
    assert.match(res.headers.get('Content-Security-Policy'), /wss:\/\/chat\.example\.com;/);
    if (name === 'sdk/browser.wasm') assert.equal(res.headers.get('Content-Type'), 'application/wasm');
    if (name === 'routes.json') assert.deepEqual(await res.json(), routes);
    else await res.arrayBuffer();
  }
  assert.equal((await get('/aa.txt')).status, 404);
  assert.equal((await get('/tcp', {Origin: origin})).status, 403);
  assert.equal((await get('/tcp', {Upgrade: 'websocket'})).status, 403);
  assert.equal((await get('/tcp', {...upgrade, Origin: 'https://other.example'})).status, 403);
  assert.equal((await get('/tcp?extra=1', upgrade)).status, 403);
  const res = await get('/tcp', upgrade);
  assert.equal(res.status, 101);
  const ws = res.webSocket;
  ws.accept();
  const closed = new Promise(resolve => ws.addEventListener('close', resolve));
  ws.send(JSON.stringify({host: 'localhost', port: 443}));
  assert.equal((await closed).code, 1011);
});

function tunnel() {
  const ws = Object.assign(new EventTarget(), {
    bufferedAmount: 0, sent: [], accept() {}, close(code) { this.code = code; },
    send(chunk) { this.sent.push(chunk); },
    receive(data) { this.dispatchEvent(new MessageEvent('message', {data})); },
  });
  const tcp = new TransformStream();
  bridge(ws, (address, options) => {
    ws.address = address;
    ws.options = options;
    return {readable: tcp.readable, writable: tcp.writable, opened: Promise.resolve(),
      closed: new Promise(() => {}), async close() { ws.destroyed = true; }};
  });
  return ws;
}

test('AY RTC pools accept exact DNS routes, not arbitrary IPs or ports', async () => {
  for (const node of ['2-5', '2-4', '2-3', '2-2', '2-1', '1-5', '1-4', '1-3', '1-2', '1-1']) {
    const host = `rtc-ai${node}.tuyacn.com`;
    const route = {host, port: 443, sni: host};
    assert.ok(routes.some(r => r.host === host && r.sni === host && r.port === 443), host);
    for (const denied of [{...route, host: '203.0.113.42'}, {...route, port: 8443}]) {
      const ws = tunnel();
      ws.receive(JSON.stringify(denied));
      await setImmediate();
      assert.equal(ws.address, undefined);
      assert.equal(ws.code, 1011);
    }
  }
});

test('approved routes carry binary data after acknowledgement; teardown is mutual', async () => {
  for (const route of [...routes, {host: 'a.tuyacn.com', port: 443}, {host: 'h1.iot-dns.com', port: 443}]) {
    const ws = tunnel();
    ws.receive(JSON.stringify(route));
    await setImmediate();
    assert.deepEqual(ws.sent, ['connected']);
    assert.deepEqual(ws.address, {hostname: route.host, port: 443});
    assert.equal(ws.options.secureTransport, 'off');
    const bytes = Uint8Array.of(1, 2, 3);
    ws.receive(bytes.buffer);
    await setImmediate();
    assert.deepEqual(ws.sent[1], bytes);
    ws.dispatchEvent(Object.assign(new Event('close'), {code: 1000}));
    assert.equal(ws.destroyed, true);
  }
});

test('cap concurrent tunnels and release a slot on close', () => {
  const sockets = Array.from({length: 8}, tunnel);
  try {
    assert.equal(bridge({}, null), false);
    sockets.pop().dispatchEvent(new Event('close'));
    sockets.push(tunnel());
    assert.equal(bridge({}, null), false);
  } finally {
    for (const ws of sockets) ws.dispatchEvent(new Event('close'));
  }
});

test('stop forwarding when the WebSocket output queue is full', async () => {
  const ws = tunnel();
  ws.receive(JSON.stringify(routes[0]));
  await setImmediate();
  ws.bufferedAmount = 131072;
  ws.receive(new ArrayBuffer(1));
  await setImmediate();
  assert.equal(ws.code, 1011);
  assert.equal(ws.destroyed, true);
  assert.deepEqual(ws.sent, ['connected']);
});

test('deny malformed routes, incorrect SNI, early data, text and oversized frames', async () => {
  for (const route of [{host: '127.0.0.1', port: 443}, {...routes[0], sni: routes[1].sni},
    {host: 'a.tuyacn.com', port: 80}, null, 'x'.repeat(1024)]) {
    const ws = tunnel();
    ws.receive(JSON.stringify(route));
    await setImmediate();
    assert.equal(ws.address, undefined);
    assert.equal(ws.code, 1011);
  }
  for (const data of [new ArrayBuffer(1), 'text', new ArrayBuffer(16385)]) {
    const ws = tunnel();
    ws.receive(JSON.stringify(routes[0]));
    if (data.byteLength !== 1) await setImmediate();
    ws.receive(data);
    assert.equal(ws.code, 1011);
    assert.equal(ws.destroyed, true);
  }
});
