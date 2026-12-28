// AudioWorklet shell around PlayerCore. Decoded songs live here only (transferred in, handed back when dropped),
// and so does the ring buffer of a live stream.
import { PlayerCore } from './player-core.js';

class RoomSyncPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.core = new PlayerCore(sampleRate);
    this.tracks = new Map();
    this.current = null;
    this.stream = null; this.epoch = -1;
    this.dropping = [];
    this.spare = new Float32Array(128);
    this.nextReport = 0;
    this.port.onmessage = (e) => this.onMessage(e.data);
  }

  onMessage(m) {
    if (m.type === 'target') this.core.setTarget(m.target);
    else if (m.type === 'gain') this.core.setGain(m.value);
    else if (m.type === 'channel') this.core.setChannel(m.value);
    else if (m.type === 'plan') this.core.setPlan(m.value); // RenderPlan from spatial.js or null
    else if (m.type === 'pcm') { // a frame as it came from the server, see SPEC.md
      const v = new DataView(m.buffer);
      if (this.stream && v.getUint32(4, true) === this.epoch && v.getUint8(1) === this.stream.length) {
        this.core.writeStream(v.getFloat64(8, true), new Int16Array(m.buffer, 24), v.getUint16(2, true));
      }
    } else if (m.type === 'stream') { // {channels, sampleRate, epoch}, or channels null = back to songs
      if (this.stream) this.dropping.push(this.stream);
      this.stream = m.channels; this.epoch = m.epoch; this.current = null;
      if (m.channels) this.core.setStream(m.channels, m.sampleRate); else this.core.setBuffer(null);
    } else if (m.type === 'load') {
      const old = this.tracks.get(m.trackId);
      if (old) this.dropping.push(old);
      this.tracks.set(m.trackId, m.channels);
      if (m.trackId === this.current) this.core.setBuffer(m.channels);
    } else if (m.type === 'use') {
      if (m.trackId === this.current) return;
      this.current = m.trackId;
      this.core.setBuffer(this.tracks.get(m.trackId) || null);
    } else if (m.type === 'drop') {
      const old = this.tracks.get(m.trackId);
      this.tracks.delete(m.trackId);
      if (m.trackId === this.current) { this.current = null; this.core.setBuffer(null); }
      if (old) this.dropping.push(old);
    }
  }

  process(_inputs, outputs) {
    const out = outputs[0], l = out[0];
    if (this.spare.length !== l.length) this.spare = new Float32Array(l.length);
    this.core.process(l, out[1] || this.spare, currentTime);
    // Give memory back to the main thread, so that it is freed there and not on the audio thread.
    if (this.dropping.length && !this.core.holds(this.dropping[0])) {
      const c = this.dropping.shift();
      this.port.postMessage({ type: 'freed', channels: c }, c.map((a) => a.buffer));
    }
    if (currentTime >= this.nextReport) {
      this.nextReport = currentTime + 0.1;
      this.port.postMessage({
        type: 'status', posError: this.core.posError, pos: this.core.position,
        sounding: this.core.sounding, jumps: this.core.jumps, trackId: this.current,
        underruns: this.core.underruns, buffered: this.core.buffered,
      });
    }
    return true;
  }
}
registerProcessor('roomsync-player', RoomSyncPlayer);
