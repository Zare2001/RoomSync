// Cuts what it hears into 20 ms frames of 16-bit stereo, with the header described in SPEC.md. Runs on the audio
// thread, so neither a busy page nor a background tab can make it lose samples.
const HEADER = 24;

class RoomSyncCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frames = Math.round(sampleRate / 50);
    this.first = 0;
    this.running = true;
    this.port.onmessage = () => { this.running = false; };
    this.next();
  }

  next() {
    this.buffer = new ArrayBuffer(HEADER + this.frames * 4);
    const v = new DataView(this.buffer);
    v.setUint8(0, 2); v.setUint8(1, 2); v.setUint16(2, this.frames, true);
    v.setUint32(4, 0, true); v.setFloat64(8, this.first, true); v.setUint32(16, sampleRate, true);
    this.pcm = new Int16Array(this.buffer, HEADER);
    this.at = 0; this.peak = 0;
  }

  process(inputs, outputs) {
    const inp = inputs[0], L = inp && inp[0], R = (inp && inp[1]) || L;
    const n = L ? L.length : outputs[0][0].length;
    for (let i = 0; i < n; i++) {
      const l = L ? L[i] : 0, r = L ? R[i] : 0, a = Math.max(Math.abs(l), Math.abs(r));
      if (a > this.peak) this.peak = a;
      const k = 2 * this.at;
      this.pcm[k] = Math.max(-32768, Math.min(32767, Math.round(l * 32768)));
      this.pcm[k + 1] = Math.max(-32768, Math.min(32767, Math.round(r * 32768)));
      if (++this.at === this.frames) {
        this.first += this.frames;
        this.port.postMessage({ buffer: this.buffer, peak: this.peak }, [this.buffer]);
        this.next();
      }
    }
    return this.running;
  }
}
registerProcessor('roomsync-capture', RoomSyncCapture);
