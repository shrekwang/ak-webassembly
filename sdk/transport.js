// Single producer/consumer per direction. mbedTLS serializes the SDK side;
// poll only observes readiness. The tunnel never receives WebAssembly.Memory.
export const OPEN = 1, EOF = 2, DRAINING = 3, FAILED = -1, CLOSED = -2;
const STATE = 0, CHANGED = 1, RX = 2, TX = 4, OUTPUT = 6;
const CAPACITY = 128 * 1024;

export class Queues {
  constructor(buffer = new SharedArrayBuffer(32 + 2 * CAPACITY)) {
    this.buffer = buffer;
    this.control = new Int32Array(buffer, 0, 8);
    this.bytes = new Uint8Array(buffer, 32);
  }
  get state() { return Atomics.load(this.control, STATE); }
  signal(index) {
    Atomics.add(this.control, index, 1);
    Atomics.notify(this.control, index);
  }
  change(state) {
    let old;
    do {
      old = this.state;
      if (old === CLOSED || (state === OPEN && old !== 0) ||
          (state === DRAINING && old !== OPEN)) return;
    } while (Atomics.compareExchange(this.control, STATE, old, state) !== old);
    this.signal(CHANGED);
    this.signal(OUTPUT);
  }
  available(q) {
    const read = Atomics.load(this.control, q);
    return (Atomics.load(this.control, q + 1) - read) >>> 0;
  }
  transfer(q, write, view) {
    const index = write ? q + 1 : q;
    const cursor = Atomics.load(this.control, index) & (CAPACITY - 1);
    const used = this.available(q);
    const n = Math.min(view.length, CAPACITY - cursor, write ? CAPACITY - used : used);
    const offset = (q === TX ? CAPACITY : 0) + cursor;
    if (write) this.bytes.set(view.subarray(0, n), offset);
    else view.set(this.bytes.subarray(offset, offset + n));
    Atomics.add(this.control, index, n);
    this.signal(q === TX && write ? OUTPUT : CHANGED);
    return n;
  }
  receive(view) {
    if (view.length > CAPACITY) return false;
    // TTS can arrive faster than the RTC pthread reads. Wait in the tunnel
    // worker to preserve WebSocket order without an unbounded overflow queue.
    const deadline = performance.now() + 1000;
    for (;;) {
      const version = Atomics.load(this.control, CHANGED);
      if (this.state !== OPEN) return false;
      if (view.length <= CAPACITY - this.available(RX)) break;
      const remaining = deadline - performance.now();
      if (remaining <= 0) return false;
      Atomics.wait(this.control, CHANGED, version, remaining);
    }
    while (view.length) view = view.subarray(this.transfer(RX, true, view));
    return true;
  }
  drain(view) { return this.transfer(TX, false, view); }
  async waitForOutput() {
    const version = Atomics.load(this.control, OUTPUT);
    if (this.state === OPEN && !this.available(TX)) {
      await Atomics.waitAsync(this.control, OUTPUT, version).value;
    }
  }
  finish() {
    // Give the tunnel a bounded chance to send SessionClose and close_notify.
    const deadline = performance.now() + 500;
    this.change(DRAINING);
    while (this.state === DRAINING) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      const version = Atomics.load(this.control, CHANGED);
      if (this.state === DRAINING) Atomics.wait(this.control, CHANGED, version, remaining);
    }
  }
  wait(events, view, ms, cancelled) {
    const deadline = performance.now() + ms;
    for (;;) {
      const version = Atomics.load(this.control, CHANGED);
      const state = this.state;
      if (state < 0 || Atomics.load(cancelled, 0)) return -3;
      if (!events && state) return state === OPEN ? 1 : -3;
      const rx = this.available(RX);
      const ready = ((rx || state === EOF) ? 1 : 0) |
                    (state === OPEN && this.available(TX) < CAPACITY ? 2 : 0);
      if (ready & events) {
        if (!view) return ready & events;
        if (events === 1) return rx ? this.transfer(RX, false, view) : 0;
        return this.transfer(TX, true, view);
      }
      if (state === EOF) return -3;
      const remaining = deadline - performance.now();
      if (remaining <= 0) return view ? -7 : 0;
      Atomics.wait(this.control, CHANGED, version, Math.min(remaining, 100));
    }
  }
}

const sockets = new Map();
let sequence = 0;
self.transport = {
  approve(host, port, sni) {
    const match = name => this.routes.find(r => r.host === name && r.port === port && r.sni === sni);
    this.rtc = match(host);
    // For a rotated IP, dial only an explicitly approved DNS route, never the new IP.
    if (!this.rtc && /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) &&
        host.split('.').every(octet => Number(octet) <= 255)) this.rtc = match(sni);
    this.rtcHost = host;
    if (!this.rtc && /^rtc-[a-z0-9-]{1,59}\.(?:tuya(?:cn|us|eu|in)|iotbing)\.com$/.test(sni)) {
      this.deniedRtc ??= `${sni}:${port}`;
    }
    return !!this.rtc;
  },
  connect(host, port, ms) {
    // The SDK's HTTP adapter treats port 80 as a plaintext request.
    if ((!this.rtc && port !== 443) || Atomics.load(this.cancelled, 0)) return 0;
    const route = this.rtc ?? {host, port};
    if (this.rtc && (this.rtcHost !== host || route.port !== port)) return 0;
    const queues = new Queues();
    const id = ++sequence;
    sockets.set(id, queues);
    this.tunnel.postMessage({id, route, buffer: queues.buffer});
    if (queues.wait(0, null, ms, this.cancelled) !== 1) {
      this.close(id);
      return 0;
    }
    // FIFO with Emscripten's subsequent pthread 'run' message.
    if (this.rtc) this.receiver.postMessage({socket: id, buffer: queues.buffer, cancelled: this.cancelled});
    return id;
  },
  io(id, events, view, ms) {
    return sockets.get(id)?.wait(events, view, ms, this.cancelled) ?? -3;
  },
  close(id) {
    const queues = sockets.get(id);
    if (!queues) return;
    sockets.delete(id);
    if (queues.state === OPEN && !Atomics.load(this.cancelled, 0)) queues.finish();
    queues.change(CLOSED);
    this.tunnel.postMessage({id});
  },
};

self.addEventListener('message', ({data}) => {
  if (data?.socket) {
    sockets.set(data.socket, new Queues(data.buffer));
    self.transport.cancelled = data.cancelled;
    self.transport.notify = message => self.postMessage({rtc: message});
  }
});
