// The context resamples to 16 kHz. Keep a bounded mono clip off the UI thread.
class Capture extends AudioWorkletProcessor {
  constructor({processorOptions: {seconds}}) {
    super();
    this.clip = new Float32Array(sampleRate * seconds);
    this.used = 0;
    this.port.onmessage = () => this.finish();
  }
  finish() {
    if (!this.clip) return;
    const samples = this.clip.subarray(0, this.used);
    this.port.postMessage(samples, [samples.buffer]);
    this.clip = null;
  }
  process(inputs) {
    if (!this.clip) return false;
    const mono = inputs[0][0];
    if (mono) {
      const count = Math.min(mono.length, this.clip.length - this.used);
      this.clip.set(mono.subarray(0, count), this.used);
      this.used += count;
      if (this.used === this.clip.length) this.finish();
    }
    return !!this.clip;
  }
}
registerProcessor('capture', Capture);
