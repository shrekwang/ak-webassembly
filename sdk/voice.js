import {maxSeconds, packetBytes, packetMs} from './validation.js';

const sampleRate = 16000;
const encoderConfig = {
  codec: 'opus', sampleRate, numberOfChannels: 1, bitrate: 16000, bitrateMode: 'constant',
  opus: {format: 'opus', frameDuration: packetMs * 1000, complexity: 0, usedtx: false},
};

export class Recording {
  async start(context, ready, failed) {
    if (!navigator.mediaDevices?.getUserMedia || !self.AudioEncoder || !context.audioWorklet ||
        !(await AudioEncoder.isConfigSupported(encoderConfig)).supported) {
      throw new Error('Voice recording requires a WebCodecs Opus encoder.');
    }
    await context.audioWorklet.addModule(new URL('./capture.worklet.js', import.meta.url));
    if (this.closed) return;
    const stream = await navigator.mediaDevices.getUserMedia({audio: {channelCount: 1}});
    this.stream = stream;
    if (this.closed) return this.release();
    stream.getAudioTracks()[0].onended = failed;
    this.node = new AudioWorkletNode(context, 'capture', {
      channelCount: 1, channelCountMode: 'explicit', processorOptions: {seconds: maxSeconds},
    });
    this.node.onprocessorerror = failed;
    this.node.port.onmessage = ({data}) => {
      this.release();
      this.samples = data;
      ready();
    };
    this.source = context.createMediaStreamSource(stream);
    this.source.connect(this.node).connect(context.destination);
    this.timer = setTimeout(() => this.finish(), maxSeconds * 1000);
  }
  finish() {
    this.node.port.postMessage('stop');
    this.stream.getTracks().forEach(track => track.stop());
  }
  release() {
    this.closed = true;
    clearTimeout(this.timer);
    this.stream?.getTracks().forEach(track => track.stop());
    this.source?.disconnect();
    this.node?.disconnect();
    this.node?.port.close();
  }
}

export async function encodeVoice(samples) {
  if (!samples.length) throw new Error('Empty recording.');
  const frames = sampleRate * packetMs / 1000;
  const bytes = new Uint8Array((Math.ceil(samples.length / frames) + 1) * packetBytes);
  let size = 0, failed = false;
  const encoder = new AudioEncoder({
    output(chunk) {
      if (chunk.byteLength !== packetBytes || chunk.duration !== packetMs * 1000 ||
          size + packetBytes > bytes.length) {
        failed = true;
        return;
      }
      chunk.copyTo(bytes.subarray(size));
      size += packetBytes;
    },
    error() { failed = true; },
  });
  try {
    encoder.configure(encoderConfig);
    const data = new AudioData({format: 'f32', numberOfFrames: samples.length,
      numberOfChannels: 1, sampleRate, timestamp: 0, data: samples});
    try { encoder.encode(data); } finally { data.close(); }
    await encoder.flush();
    if (failed || !size) throw new Error('Unsupported Opus format.');
    return bytes.subarray(0, size);
  } finally {
    if (encoder.state !== 'closed') encoder.close();
  }
}

// One decoder per reply: several frames can share a single RTC START flag.
export class Playback {
  sources = new Set();
  next = 0;
  duration = 0;
  timestamp = 0;
  // Leave room for in-flight decoded frames before reaching the hard limits.
  get backpressured() {
    return this.decoder?.decodeQueueSize >= 64 || this.next - this.context.currentTime >= 30 ||
      this.sources.size >= 2500;
  }
  get elapsed() {
    if (!this.context) return 0;
    const queued = Math.max(0, this.next - this.context.currentTime);
    return Math.max(0, this.duration - queued);
  }
  constructor(context) {
    this.context = context;
  }
  push(bytes, durationMs, format) {
    if (this.stopped) return;
    try {
      if (format !== 'pcm' && format !== 'opus') return this.stop('Unsupported audio format from Tuya.');
      if (this.blocked || this.context?.state !== 'running') return this.stop('Playback blocked. Allow audio for this site.');
      if (format === 'pcm') {
        // A packet boundary can split a little-endian 16-bit sample.
        if (this.lowByte !== undefined) {
          const joined = new Uint8Array(bytes.length + 1);
          joined[0] = this.lowByte;
          joined.set(bytes, 1);
          bytes = joined;
        }
        this.lowByte = bytes.length % 2 ? bytes.at(-1) : undefined;
        if (bytes.length < 2) return;
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const buffer = this.context.createBuffer(1, Math.floor(bytes.length / 2), sampleRate);
        const samples = buffer.getChannelData(0);
        for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true) / 32768;
        return this.schedule(buffer);
      }
      if (!self.AudioDecoder) return this.stop('This browser cannot decode the Opus reply.');
      if (!this.decoder) {
        this.decoder = new AudioDecoder({output: frame => this.decoded(frame), error: () => this.stop(true)});
        // Raw Opus decodes at 48 kHz regardless of the encoder's input rate.
        this.decoder.configure({codec: 'opus', sampleRate: 48000, numberOfChannels: 1});
      }
      if (this.decoder.decodeQueueSize >= 512) return this.stop(true);
      this.decoder.decode(new EncodedAudioChunk({type: 'key', data: bytes, timestamp: this.timestamp}));
      this.timestamp += (durationMs || packetMs) * 1000;
    } catch { this.stop(true); }
  }
  decoded(frame) {
    try {
      if (this.stopped) return;
      const buffer = this.context.createBuffer(1, frame.numberOfFrames, frame.sampleRate);
      frame.copyTo(buffer.getChannelData(0), {planeIndex: 0, format: 'f32-planar'});
      this.schedule(buffer);
    } catch { this.stop(true); }
    finally { frame.close(); }
  }
  schedule(buffer) {
    const ctx = this.context;
    if (this.next - ctx.currentTime > 60 || this.sources.size >= 3000) return this.stop(true);
    if (!this.signal && buffer.getChannelData(0).some(v => Math.abs(v) > .0001)) this.signal = true;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    source.onended = () => {
      this.sources.delete(source);
      if (!this.sources.size) this.drained?.();
    };
    if (this.next < ctx.currentTime || !this.next) this.next = ctx.currentTime + .08;
    source.start(this.next);
    this.next += buffer.duration;
    this.duration += buffer.duration;
    this.sources.add(source);
  }
  async finish() {
    if (this.stopped) return;
    try {
      await this.decoder?.flush();
      if (this.sources.size) await new Promise(resolve => { this.drained = resolve; });
      if (!this.stopped && this.lowByte !== undefined) this.failed = 'Incomplete PCM audio reply.';
      else if (!this.stopped && this.next && !this.signal) this.failed = 'The audio reply was silent.';
      else if (!this.stopped && this.decoder && !this.next) this.failed = 'No audio decoded.';
      else if (!this.stopped && this.signal) this.completed = true;
    } catch { if (!this.stopped) this.stop(true); }
    finally { this.stop(); }
  }
  stop(failed = false) {
    this.stopped = true;
    if (failed) this.failed = failed === true ? 'Could not play the audio reply.' : failed;
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    for (const source of this.sources) source.stop();
    this.sources.clear();
    this.drained?.();
  }
}
