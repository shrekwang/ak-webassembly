import {approved} from '../relay/policy.mjs';

export const routes = [
  {host: '139.224.232.197', port: 443, sni: 'rtc-ai1-3.tuyacn.com'},
  {host: '101.132.65.94', port: 443, sni: 'rtc-ai1-5.tuyacn.com'},
  ...[1, 2].flatMap(pool => [1, 2, 3, 4, 5].map(node => {
    const host = `rtc-ai${pool}-${node}.tuyacn.com`;
    return {host, port: 443, sni: host};
  })),
];

const frame = 16384, limit = 131072;
let active = 0;

export function bridge(ws, connect) {
  if (active >= 8) return false; // Per isolate, not an account-wide quota.
  ws.binaryType = 'arraybuffer';
  ws.accept();
  active++;
  let socket, writer, ended = false, pending = 0;
  let timer = setTimeout(abort, 10000);
  function touch() {
    clearTimeout(timer);
    timer = setTimeout(abort, 120000);
  }
  function abort() { finish(1011); }
  function finish(code) {
    if (ended) return;
    ended = true;
    active--;
    clearTimeout(timer);
    try { ws.close(code); } catch {}
    if (!socket) return;
    const close = () => socket.close().catch(() => {});
    if (writer && code === 1000 && pending) {
      const deadline = setTimeout(close, 1000);
      writer.close().catch(() => {}).finally(() => { clearTimeout(deadline); close(); });
    } else close();
  }
  async function open(data) {
    if (typeof data !== 'string' || data.length > 1024 ||
        new TextEncoder().encode(data).length > 1024) return abort();
    const route = JSON.parse(data);
    if (!approved(route, routes)) return abort();
    // The SDK, not the relay, negotiates and verifies TLS.
    socket = connect({hostname: route.host, port: route.port}, {secureTransport: 'off'});
    socket.closed.catch(abort);
    await socket.opened;
    if (ended) return;
    writer = socket.writable.getWriter();
    touch();
    ws.send('connected');
    const reader = socket.readable.getReader();
    while (!ended) {
      const {value, done} = await reader.read();
      if (done) return finish(1000);
      if (ended) return;
      touch();
      for (let i = 0; i < value.length; i += frame) {
        const chunk = value.subarray(i, i + frame);
        if (!(ws.bufferedAmount + chunk.length <= limit)) return abort();
        ws.send(chunk);
      }
    }
  }
  ws.addEventListener('error', abort);
  ws.addEventListener('close', event => finish(event.code === 1000 ? 1000 : 1011));
  ws.addEventListener('message', async ({data}) => {
    if (ended) return;
    try {
      if (!socket) return await open(data);
      if (!writer || !(data instanceof ArrayBuffer) || !data.byteLength ||
          data.byteLength > frame || pending + data.byteLength > limit) return abort();
      touch();
      const length = data.byteLength;
      pending += length;
      await writer.write(new Uint8Array(data));
      pending -= length;
    } catch { abort(); }
  });
  return true;
}
