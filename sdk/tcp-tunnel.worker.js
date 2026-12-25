import {Queues, OPEN, EOF, DRAINING, CLOSED, FAILED} from './transport.js';

const sockets = new Map();

async function pump(ws, queues) {
  const chunk = new Uint8Array(16384);
  for (;;) {
    await queues.waitForOutput();
    const state = queues.state;
    if (state !== OPEN && state !== DRAINING) return;
    if (ws.bufferedAmount >= 65536) {
      await new Promise(resolve => setTimeout(resolve, 10));
      continue;
    }
    const n = queues.drain(chunk);
    if (n) ws.send(chunk.subarray(0, n));
    else if (state === DRAINING) return ws.close(1000);
  }
}

self.onmessage = ({data: {id, route, buffer}}) => {
  if (!buffer) {
    sockets.get(id)?.close();
    return;
  }
  const queues = new Queues(buffer);
  if (queues.state !== 0) return;
  const loopback = location.protocol === 'http:' && location.hostname === '127.0.0.1';
  const ws = new WebSocket(`${loopback ? 'ws' : 'wss'}://${location.host}/tcp`);
  sockets.set(id, ws);
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => ws.send(JSON.stringify(route));
  const fail = () => {
    queues.change(FAILED);
    ws.close();
  };
  ws.onmessage = ({data}) => {
    if (queues.state === DRAINING || queues.state === CLOSED) return;
    if (queues.state === 0 && data === 'connected') {
      queues.change(OPEN);
      pump(ws, queues).catch(fail);
    } else if (queues.state !== OPEN || !(data instanceof ArrayBuffer) ||
               !queues.receive(new Uint8Array(data))) {
      fail();
    }
  };
  ws.onerror = fail;
  ws.onclose = event => {
    sockets.delete(id);
    if (queues.state === DRAINING) queues.change(CLOSED);
    else queues.change(event.wasClean && event.code === 1000 && queues.state === OPEN ? EOF : FAILED);
  };
};

self.postMessage({ready: true});
