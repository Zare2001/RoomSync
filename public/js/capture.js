// Captures the sound of another browser tab (Spotify's web player) and hands it out in frames for the server.

const PEAKS = 50; // frames of 20 ms

export class TabCapture {
  constructor() {
    /** Called once when the sharing ends without stop(), for instance through Chrome's own "Stop sharing" button. */
    this.onended = null;
    this._stream = null; this._ctx = null; this._node = null; this._peaks = []; this._busy = false;
  }

  /** Only Chrome and its relatives can capture the sound of a tab, and only they know this constraint. */
  static get supported() {
    const m = globalThis.navigator?.mediaDevices;
    return !!(m?.getDisplayMedia && globalThis.AudioWorkletNode && m.getSupportedConstraints?.().suppressLocalAudioPlayback);
  }

  /** Did Chrome agree to silence the captured tab on this computer? null while not capturing. */
  get localSilenced() {
    const t = this._stream?.getAudioTracks()[0];
    return t ? t.getSettings().suppressLocalAudioPlayback === true : null;
  }

  /** The tab's picture, for the movie window. */
  get videoTrack() { return this._stream?.getVideoTracks()[0] || null; }

  /** Loudest sample of the last second, 0..1. */
  get peak() { return this._peaks.length ? Math.max(...this._peaks) : 0; }

  /** Must be called directly in a click. onFrame gets an ArrayBuffer (type 2) every 20 ms, silent ones included. */
  async start(onFrame, { picture = false } = {}) {
    if (!TabCapture.supported) throw new Error('This browser cannot capture the sound of a tab. Use Chrome.');
    if (this._busy) throw new Error('Already capturing');
    this._busy = true;
    let ctx = null, stream = null;
    try {
      // Nothing may come before this: the browser only shows the picker while the click counts.
      const asking = navigator.mediaDevices.getDisplayMedia({
        video: picture ? { displaySurface: 'browser', width: { max: 1920 }, height: { max: 1080 }, frameRate: { max: 60, ideal: 30 } }
          : { displaySurface: 'browser', width: { max: 320 }, height: { max: 180 }, frameRate: { max: 1 } },
        audio: {
          suppressLocalAudioPlayback: true, echoCancellation: false, noiseSuppression: false, autoGainControl: false,
          channelCount: 2, sampleRate: 48000,
        },
        selfBrowserSurface: 'exclude', systemAudio: 'exclude', surfaceSwitching: 'exclude', monitorTypeSurfaces: 'exclude',
      });
      asking.catch(() => {}); // it is awaited below; this only avoids a warning if the next line throws
      ctx = this._context();
      const loading = ctx.audioWorklet.addModule(new URL('./capture-worklet.js', import.meta.url));
      loading.catch(() => {});
      try { stream = await asking; } catch (e) {
        throw e?.name === 'NotAllowedError'
          ? Object.assign(new Error('No tab was shared.'), { name: 'NotAllowedError' }) : e;
      }
      if (!stream.getAudioTracks().length) {
        throw new Error('The tab was shared without sound. Try again, choose the tab and tick "Also share tab audio".');
      }
      await loading;
      if (!this._busy) throw Object.assign(new Error('Capture was stopped'), { name: 'AbortError' });
      const node = new AudioWorkletNode(ctx, 'roomsync-capture', {
        numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2],
        channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers',
      });
      node.port.onmessage = (e) => { // messages, unlike timers, are not slowed down in a background tab
        if (this._node !== node) return;
        this._peaks.push(e.data.peak); if (this._peaks.length > PEAKS) this._peaks.shift();
        onFrame(e.data.buffer);
      };
      // The worklet's output is silent. The gain only makes sure of that; the connection keeps the worklet running.
      const mute = ctx.createGain(); mute.gain.value = 0;
      const source = ctx.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
      source.connect(node).connect(mute).connect(ctx.destination);
      this._stream = stream; this._ctx = ctx; this._node = node; this._source = source;
      ctx.addEventListener('statechange', () => { if (this._ctx === ctx && ctx.state !== 'running') ctx.resume().catch(() => {}); });
      // The video track stays on (1 small picture per second): it is what the browser's sharing is tied to.
      for (const t of stream.getTracks()) t.addEventListener('ended', () => this._ended(stream));
      await ctx.resume();
      if (stream.getTracks().some((t) => t.readyState === 'ended')) this._ended(stream);
    } catch (e) {
      stream?.getTracks().forEach((t) => t.stop());
      this.stop();
      if (ctx && ctx.state !== 'closed') ctx.close().catch(() => {});
      throw e;
    }
  }

  _context() {
    const o = { sampleRate: 48000, latencyHint: 'interactive' };
    // Without an output device the context runs on the computer's clock and never touches the speakers.
    try { return new AudioContext({ ...o, sinkId: { type: 'none' } }); } catch { return new AudioContext(o); }
  }

  _ended(stream) {
    if (this._stream !== stream) return;
    this.stop();
    if (this.onended) this.onended();
  }

  stop() {
    this._busy = false;
    const s = this._stream, c = this._ctx, n = this._node;
    this._stream = this._ctx = this._node = this._source = null; this._peaks = [];
    if (n) { n.port.postMessage('stop'); n.port.onmessage = null; }
    if (s) for (const t of s.getTracks()) t.stop();
    if (c && c.state !== 'closed') c.close().catch(() => {});
  }
}
