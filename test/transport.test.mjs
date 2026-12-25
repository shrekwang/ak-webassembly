import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Worker} from 'node:worker_threads';

globalThis.self = new EventTarget();
const {Queues, OPEN} = await import('../sdk/transport.js');

test('a TTS burst waits for the reader without losing bytes at the ring boundary', async t => {
  const queues = new Queues();
  queues.change(OPEN);
  const first = new Uint8Array(120 * 1024).fill(1);
  const burst = new Uint8Array(32 * 1024).fill(2);
  assert.ok(queues.receive(first));
  const reader = new Worker(`
    const {parentPort, workerData} = require('node:worker_threads');
    globalThis.self = new EventTarget();
    import(workerData.url).then(({Queues}) => {
      const queues = new Queues(workerData.buffer);
      const data = new Uint8Array(workerData.size);
      const cancel = new Int32Array(new SharedArrayBuffer(4));
      let offset = 0;
      while (offset < data.length) {
        const n = queues.wait(1, data.subarray(offset), 2000, cancel);
        if (n <= 0) break;
        offset += n;
      }
      parentPort.postMessage(data.slice(0, offset));
    });`, {eval: true, workerData: {url: new URL('../sdk/transport.js', import.meta.url).href,
      buffer: queues.buffer, size: first.length + burst.length}});
  t.after(() => reader.terminate());
  const result = new Promise((resolve, reject) => {
    reader.once('message', resolve);
    reader.once('error', reject);
  });
  assert.ok(queues.receive(burst));
  const data = await result;
  assert.deepEqual(data.subarray(0, first.length), first);
  assert.deepEqual(data.subarray(first.length), burst);
});

test('a stalled reader still has a bounded receive queue', () => {
  const queues = new Queues();
  queues.change(OPEN);
  assert.ok(queues.receive(new Uint8Array(128 * 1024)));
  assert.equal(queues.receive(new Uint8Array(1)), false);
});
