import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createServer as httpServer} from 'node:http';
import {createServer as httpsServer} from 'node:https';
import {BlockList, connect, isIPv4} from 'node:net';
import {lookup} from 'node:dns/promises';
import {X509Certificate} from 'node:crypto';
import {WebSocketServer, WebSocket} from 'ws';
import {approved, files, headers} from './policy.mjs';

const dev = process.argv[2] === '--dev';
const [web, certPath, keyPath, rootsPath, policyPath] = process.argv.slice(dev ? 3 : 2);
if (!web || (!dev && !policyPath)) throw new Error('Usage: node server.mjs WEB CERT KEY ROOTS RTC_ROUTES or --dev WEB');
const port = Number(process.env.RELAY_PORT ?? 8443);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid relay port');
const authority = `127.0.0.1:${port}`;
const origin = `${dev ? 'http' : 'https'}://${authority}`;

// IPv4 only; never pass an unchecked hostname to net.connect for a second lookup.
const blocked = new BlockList();
for (const range of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.31.196.0/24',
  '192.52.193.0/24', '192.88.99.0/24', '192.168.0.0/16', '192.175.48.0/24',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3',
]) {
  const [network, bits] = range.split('/');
  blocked.addSubnet(network, Number(bits));
}
const publicIP = address => isIPv4(address) && !blocked.check(address);
const domain = name => typeof name === 'string' && name.length <= 253 &&
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(name);

// Each approved IP is an exact /32. Never derive the list from a Session token.
const policy = dev ? (await import('../cloudflare/tunnel.mjs')).routes : JSON.parse(readFileSync(policyPath, 'utf8'));
const routes = policy.map(({host, port, sni}) => {
  if (!(publicIP(host) || domain(host)) || !domain(sni) ||
      !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid RTC policy');
  return {host, port, sni};
});
if (!routes.length) throw new Error('RTC policy is empty');

// Publish only CA certificates, not a key or stray contents of a PEM file.
const pem = dev ? (await import('./roots.mjs')).rootsPem : readFileSync(rootsPath, 'utf8');
const certificate = /-----BEGIN CERTIFICATE-----[a-zA-Z0-9+/=\r\n]+-----END CERTIFICATE-----/g;
const roots = pem.match(certificate);
if (!roots || pem.length > 65536 || pem.replace(certificate, '').trim() ||
    roots.some(root => !new X509Certificate(root).ca)) throw new Error('Invalid CA file');

const assets = new Map([
  ['/roots.pem', ['application/x-pem-file', roots.join('\n') + '\n']],
  ['/routes.json', ['application/json', JSON.stringify(routes)]],
]);
for (const file of files) {
  const type = {'html': 'text/html', css: 'text/css', wasm: 'application/wasm'}[file.split('.').pop()];
  assets.set('/' + file, [type ?? 'text/javascript', readFileSync(join(web, file))]);
}
assets.set('/', assets.get('/index.html'));

function allowed(req) {
  return req.headers.host === authority && req.method === 'GET' &&
    (req.headers.origin === undefined || req.headers.origin === origin);
}
const server = dev ? httpServer() : httpsServer({cert: readFileSync(certPath), key: readFileSync(keyPath)});
server.on('request', (req, res) => {
  const asset = assets.get(req.url);
  if (!allowed(req) || !asset) return res.writeHead(404).end();
  res.writeHead(200, {'Content-Type': asset[0], ...headers(authority, dev, req.url)});
  res.end(asset[1]);
});

const tunnels = new WebSocketServer({noServer: true, maxPayload: 16384, perMessageDeflate: false});
server.maxConnections = 32;
server.on('upgrade', (req, socket, head) => {
  if (!allowed(req) || req.headers.origin !== origin || req.url !== '/tcp' || tunnels.clients.size >= 8) {
    return socket.destroy();
  }
  tunnels.handleUpgrade(req, socket, head, bridge);
});

function bridge(ws) {
  let upstream;
  const abort = () => { upstream?.destroy(); ws.terminate(); };
  const deadline = setTimeout(abort, 10000);
  ws.on('error', abort);
  ws.on('close', code => {
    clearTimeout(deadline);
    if (code === 1000 && upstream?.writable && !upstream.connecting) {
      upstream.setTimeout(1000);
      upstream.end(() => upstream.destroy());
    } else upstream?.destroy();
  });
  ws.once('message', async (data, binary) => {
    // Pipelined data before the upstream connect acknowledgement is invalid.
    ws.on('message', abort);
    try {
      if (binary || data.length > 1024) return abort();
      const route = JSON.parse(data.toString());
      if (!approved(route, routes)) return abort();
      const {host, port} = route;
      const {address} = await lookup(host, {family: 4});
      if (!publicIP(address) || ws.readyState !== WebSocket.OPEN) return abort();
      upstream = connect({host: address, port, family: 4});
      upstream.on('error', abort);
      upstream.setTimeout(120000, abort);
      upstream.once('connect', () => {
        clearTimeout(deadline);
        ws.off('message', abort);
        ws.on('message', (chunk, binary) => {
          if (!binary || upstream.writableLength + chunk.length > 131072) return abort();
          if (!upstream.write(chunk)) ws.pause();
        });
        upstream.on('drain', () => ws.resume());
        ws.send('connected');
        upstream.on('data', chunk => {
          if (ws.bufferedAmount + chunk.length > 131072) return abort();
          upstream.pause();
          ws.send(chunk, error => error ? abort() : upstream.resume());
        });
        upstream.once('end', () => ws.close(1000));
      });
    } catch { abort(); }
  });
}
server.listen(port, '127.0.0.1', () => console.log(`Demo: ${origin}/`));
