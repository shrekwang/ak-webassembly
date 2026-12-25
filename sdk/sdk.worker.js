import createBrowser from './browser.mjs';
import {validateCredentials, encodeText, regions, validateVoice, packetMs, packetBytes} from './validation.js';

let sdk, input, tunnel;
let phase = 'init';
const decoder = new TextDecoder();

function close(error = 0) {
  if (phase === 'closed') return;
  phase = 'closed';
  try {
    sdk?._browser_close();
  } finally {
    sdk?.PThread.terminateAllThreads();
    tunnel?.terminate();
    self.postMessage({closed: true, error, deniedRtc: error === 12 ? self.transport.deniedRtc : undefined});
    self.close();
  }
}

// TAI_STREAM_* from tuya_ai.h. Only hold possible JSON envelopes; plain
// prose and complete NLG objects should stream before the turn ends.
const ONE_SHOT = 0, START = 1, END = 3;
let envelope = '';

function emitText(text, final) {
  if (!text && !envelope) return;
  if (envelope || /^\s*(?:\{|$)/.test(text)) {
    if (envelope.length + text.length > 65536) return close(10);
    envelope += text;
    if (!final && !text.trimEnd().endsWith('}')) return;
    text = envelope;
    try {
      const line = JSON.parse(text);
      if (line?.bizType === 'ASR') {
        if (line.eof === 1 && typeof line.data?.text === 'string' && line.data.text.trim()) {
          self.postMessage({transcript: line.data.text});
        }
        text = '';
      } else if (line?.bizType === 'SKILL') text = '';
      else if (line?.bizType === 'NLG' && typeof line.data?.content === 'string') {
        text = line.data.content;
      }
    } catch {
      if (!final) return;
    }
    envelope = '';
  }
  if (text) self.postMessage({text});
}

function notify({kind, flag, bytes}) {
  if (phase === 'closed') return;
  if (kind === 3) return close(10);
  if (phase !== 'reply' && phase !== 'upload') return;
  if (kind === 4 || kind === 5 || kind === 6) {
    const audio = new Uint8Array(bytes);
    const format = kind === 4 ? 'opus' : kind === 5 ? 'pcm' : 'unsupported';
    self.postMessage({audio, durationMs: flag, format}, [audio.buffer]);
  } else if (kind === 1) {
    if (flag === START || flag === ONE_SHOT) {
      decoder.decode();
      envelope = '';
    }
    const final = flag === END || flag === ONE_SHOT;
    emitText(decoder.decode(bytes, {stream: !final}), final);
  } else if (kind === 2) {
    if (phase === 'upload') return close(9);
    emitText(decoder.decode(), true);
    phase = 'send';
    self.postMessage({done: true});
  }
}

async function initialize(cancelled) {
  const [roots, routes, module] = await Promise.all([
    fetch('/roots.pem'), fetch('/routes.json'),
    createBrowser({print() {}, printErr() {}}),
  ]);
  if (phase === 'closed') return;
  sdk = module;
  if (!roots.ok || !routes.ok) return close(1);
  const pem = new Uint8Array(await roots.arrayBuffer());
  const policy = await routes.json();
  if (phase === 'closed') return;
  if (!pem.length || pem.length > 65536) return close(1);
  input = sdk.HEAPU8.subarray(sdk._browser_input(), sdk._browser_input() + 65536);
  input.set(pem);
  if (sdk._browser_init(pem.length)) return close(1);
  tunnel = new Worker(new URL('./tcp-tunnel.worker.js', import.meta.url), {type: 'module'});
  // This is the only prestarted pthread. It blocks inside the RTC receive loop,
  // so install its socket before pthread_create and deliver callbacks by message.
  const [receiver] = sdk.PThread.unusedWorkers;
  Object.assign(self.transport, {routes: policy, receiver, notify, tunnel, cancelled});
  receiver.addEventListener('message', ({data}) => {
    if (data.rtc) notify(data.rtc);
  });
  tunnel.onerror = () => close(10);
  // Chromium queues early posts until the nested worker starts. Let the owner
  // process that startup before its first synchronous PAL wait.
  await new Promise(resolve => tunnel.addEventListener('message', resolve, {once: true}));
  if (phase === 'closed') return;
  phase = 'iot';
  self.postMessage({done: true});
}

async function upload(packets) {
  validateVoice(packets);
  phase = 'upload';
  if (sdk._browser_audio_start()) return 9;
  for (let offset = 0; offset < packets.length; offset += packetBytes) {
    if (phase !== 'upload' || Atomics.load(self.transport.cancelled, 0)) return 9;
    input.set(packets.subarray(offset, offset + packetBytes));
    if (sdk._browser_audio_chunk(packetBytes)) return 9;
    // Match native pacing, allowing close and receive messages between writes.
    await new Promise(resolve => setTimeout(resolve, packetMs));
  }
  if (phase !== 'upload' || Atomics.load(self.transport.cancelled, 0)) return 9;
  phase = 'reply';
  return sdk._browser_audio_end();
}

self.onmessage = async ({data: {op, value}}) => {
  try {
    if (op === 'close') return close();
    if (op !== phase) return close(10);
    let rc;
    switch (op) {
      case 'init': return await initialize(value);
      case 'iot': {
        const fields = validateCredentials(value);
        input.fill(0, 0, 96);
        fields.forEach((field, i) => {
          input.set(field, i * 32);
          field.fill(0);
        });
        rc = sdk._browser_iot(regions.indexOf(value.region));
        phase = 'token';
        break;
      }
      case 'token':
        rc = sdk._browser_token();
        phase = 'rtc';
        break;
      case 'rtc':
        rc = sdk._browser_rtc();
        phase = 'send';
        break;
      case 'send': {
        if (value instanceof Uint8Array) {
          rc = await upload(value);
        } else {
          const text = encodeText(value);
          input.set(text);
          phase = 'reply';
          rc = sdk._browser_send(text.length);
        }
        Atomics.store(self.transport.cancelled, 1, 0);
        if (!rc) return; // resolve only after EventEnd
        break;
      }
      default: return close(10);
    }
    if (rc) return close(rc);
    self.postMessage({done: true});
  } catch {
    close(1);
  }
};
