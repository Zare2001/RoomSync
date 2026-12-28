// Sends the microphone to the page as mono chunks, each stamped with its context frame.
const CHUNK = 4096;

class RecorderProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.active = true;
    this.begin();
    this.port.onmessage = (e) => {
      if (e.data !== 'stop') return;
      this.flush();
      this.active = false;
      this.port.postMessage({ done: true });
    };
  }
  begin() { this.buf = new Float32Array(CHUNK); this.n = 0; this.frame = 0; }
  flush() {
    if (this.n) {
      const data = this.buf.slice(0, this.n);
      this.port.postMessage({ frame: this.frame, data }, [data.buffer]);
    }
    this.begin();
  }
  process(inputs) {
    if (!this.active) return false;
    const input = inputs[0] && inputs[0][0];
    const size = input ? input.length : 128;
    // Dropped render blocks show up as a jump of currentFrame: start a new chunk there.
    if (this.n && (this.n + size > CHUNK || this.frame + this.n !== currentFrame)) this.flush();
    if (!this.n) this.frame = currentFrame;
    if (input) this.buf.set(input, this.n); // no input yet = silence
    this.n += size;
    return true;
  }
}
registerProcessor('roomsync-recorder', RecorderProcessor);
