import {validateCredentials, validateVoice, encodeText} from './validation.js';

export {regions, encodeText, parseDeviceTable, validateCredentials} from './validation.js';
export {Recording, Playback, encodeVoice} from './voice.js';

const errors = [
  'Disconnected.', 'Could not load the browser SDK or trust configuration.',
  'Device initialization failed.', 'Token request failed. Check the credentials, region and relay.',
  'Invalid Session token.',
  'Device rejected (GATEWAY_NOT_EXISTS).', 'Consent required (CHILD_PRIVACY_AGREEMENT_REQUIRED).',
  'Agent unavailable (ISSUE_TOKEN_FAILED).', 'Could not open the secure RTC connection.',
  'Send failed. The message was not replayed.', 'The connection closed unexpectedly.',
  'Request timed out. Connect again to start a new Session.',
  'Credentials accepted. The RTC server is not on the relay allowlist.',
];

export function supported() {
  const loopback = location.protocol === 'http:' && location.hostname === '127.0.0.1';
  return (location.protocol === 'https:' || loopback) && self.isSecureContext && self.crossOriginIsolated &&
    typeof SharedArrayBuffer === 'function' && typeof Atomics.waitAsync === 'function' &&
    typeof String.prototype.isWellFormed === 'function';
}

let active = false;
export const AgenticKit = {
  async create({signal, onDisconnect} = {}) {
    if (!supported()) throw new Error('Use an isolated page over HTTPS or local HTTP on 127.0.0.1 in a current browser.');
    if (active) throw new Error('Close the current connection first.');
    signal?.throwIfAborted();
    const worker = new Worker(new URL('./sdk.worker.js', import.meta.url), {type: 'module'});
    active = true;
    // Slot 0 cancels PAL waits; slot 1 spans dispatch through the last upload write.
    const cancelled = new Int32Array(new SharedArrayBuffer(8));
    let phase = 'init', pending, timer, handle, listener, audioListener, timedOut = false;
    let resolveClose, transcriptListener;
    const closed = new Promise(resolve => { resolveClose = resolve; });

    function finish(code, deniedRtc) {
      if (phase === 'closed') return;
      const unexpected = phase !== 'closing' && !pending;
      phase = 'closed';
      active = false;
      clearTimeout(timer);
      signal?.removeEventListener('abort', close);
      worker.terminate();
      const message = timedOut ? errors[11] : errors[code] ?? errors[10];
      const error = new Error(!timedOut && deniedRtc ? `${message} ${deniedRtc}` : message);
      pending?.reject(error);
      pending = handle = listener = transcriptListener = audioListener = null;
      resolveClose();
      if (unexpected) onDisconnect?.(error);
    }
    function close() {
      if (phase !== 'closed' && phase !== 'closing') {
        phase = 'closing';
        clearTimeout(timer);
        // Only interrupt blocking SDK calls. Idle and receiving Sessions can
        // send SessionClose and the TLS close notification on the owner.
        if (pending && (pending.op !== 'send' || Atomics.load(cancelled, 1))) {
          Atomics.store(cancelled, 0, 1);
        }
        worker.postMessage({op: 'close'});
        timer = setTimeout(() => finish(0), 2500);
      }
      return closed;
    }
    signal?.addEventListener('abort', close, {once: true});
    worker.onerror = event => { event.preventDefault(); finish(10); };
    worker.onmessage = ({data}) => {
      if (data.closed) return finish(data.error, data.deniedRtc);
      if (phase === 'closing' || phase === 'closed' || !pending) return;
      if (data.text && pending.op === 'send') listener?.(data.text);
      if (data.transcript && pending.op === 'send') transcriptListener?.(data.transcript);
      if (data.audio && pending.op === 'send') audioListener?.(data.audio, data.durationMs, data.format);
      if (data.done) {
        clearTimeout(timer);
        phase = pending.next;
        pending.resolve();
        pending = null;
      }
    };
    function request(op, next, value) {
      if (pending || phase !== op) return Promise.reject(new Error('Action unavailable.'));
      return new Promise((resolve, reject) => {
        if (op === 'send') Atomics.store(cancelled, 1, 1);
        pending = {resolve, reject, op, next};
        timer = setTimeout(() => {
          timedOut = true;
          close();
        }, 60000);
        worker.postMessage({op, value});
      });
    }
    await request('init', 'iot', cancelled);
    return {
      iot: {
        async connect({device_id, sec_key, local_key, region = 'AY'}) {
          const fields = {device_id, sec_key, local_key, region};
          validateCredentials(fields).forEach(bytes => bytes.fill(0));
          return request('iot', 'token', fields);
        },
        async getSessionToken() {
          await request('token', 'rtc');
          handle = Object.freeze({});
          return handle;
        },
      },
      rtc: {
        onText(callback) { listener = callback; },
        onTranscript(callback) { transcriptListener = callback; },
        onAudio(callback) { audioListener = callback; },
        async sendVoice(packets) {
          validateVoice(packets);
          return request('send', 'send', packets);
        },
        async connect(session) {
          if (!handle || session !== handle) throw new Error('Invalid or expired Session handle.');
          handle = null;
          return request('rtc', 'send');
        },
        async sendText(text) {
          encodeText(text);
          return request('send', 'send', text);
        },
      },
      close,
    };
  },
};
