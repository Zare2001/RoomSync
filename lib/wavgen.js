'use strict';
// Synthesizes the two built-in tracks. Everything here is original and generated from maths.
const fs = require('fs');
const path = require('path');
const RATE = 48000;

function encodeWav(channels) {
  const n = channels[0].length;
  const nc = channels.length;
  const buf = Buffer.alloc(44 + n * nc * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * nc * 2, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(nc, 22);
  buf.writeUInt32LE(RATE, 24); buf.writeUInt32LE(RATE * nc * 2, 28);
  buf.writeUInt16LE(nc * 2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * nc * 2, 40);
  let o = 44;
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < nc; c++) {
      buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, channels[c][i])) * 32767), o);
      o += 2;
    }
  }
  return buf;
}

function clickTest() {
  const out = new Float32Array(60 * RATE);
  for (let k = 0; k < 120; k++) {
    const accent = k % 4 === 0;
    const f = accent ? 3200 : 2000;
    const amp = accent ? 0.95 : 0.6;
    const at = k * RATE / 2;
    for (let i = 0; i < RATE * 0.012; i++) {
      const t = i / RATE;
      out[at + i] = amp * Math.cos(2 * Math.PI * f * t) * Math.exp(-t / 0.0018); // full level on sample 0
    }
  }
  return encodeWav([out]);
}

function demoLoop() {
  const BEAT = 0.5; // 120 bpm, 16 bars = 32 s
  const N = 32 * RATE;
  const L = new Float32Array(N);
  const R = new Float32Array(N);
  const hz = (m) => 440 * 2 ** ((m - 69) / 12);
  let seed = 12345;
  const noise = () => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return seed / 0x3fffffff - 1; };
  // Tails wrap around to the start, so the file loops seamlessly.
  const add = (start, dur, pan, fn) => {
    const s0 = Math.round(start * RATE);
    const gl = Math.cos((pan + 1) * Math.PI / 4);
    const gr = Math.sin((pan + 1) * Math.PI / 4);
    for (let i = 0; i < dur * RATE; i++) {
      const v = fn(i / RATE);
      const j = (s0 + i) % N;
      L[j] += v * gl;
      R[j] += v * gr;
    }
  };
  const W = 2 * Math.PI;
  const chords = [ // Dm9, Bbmaj7, Fmaj9, C6
    { bass: 38, notes: [57, 60, 64, 65] }, { bass: 34, notes: [57, 58, 62, 65] },
    { bass: 41, notes: [57, 60, 64, 67] }, { bass: 36, notes: [55, 60, 64, 69] },
  ];
  const arp = [0, 2, 1, 3, 2, 0, 3, 1];
  for (let bar = 0; bar < 16; bar++) {
    const t0 = bar * 4 * BEAT;
    const ch = chords[bar % 4];
    ch.notes.forEach((m, i) => {
      const f = hz(m);
      add(t0, 2.6, i / 1.5 - 1, (t) => {
        const env = Math.min(1, t / 0.25) * (t > 1.9 ? Math.max(0, 1 - (t - 1.9) / 0.7) : 1);
        return 0.04 * env * (Math.sin(W * f * t) + 0.5 * Math.sin(W * f * 1.004 * t) + 0.2 * Math.sin(W * 2 * f * t));
      });
    });
    for (const [b, up] of [[0, 0], [1.5, 0], [2.5, 12], [3, 0]]) {
      const f = hz(ch.bass + up);
      add(t0 + b * BEAT, 0.42, 0, (t) => 0.27 * Math.min(1, t / 0.005) * Math.exp(-t * 5) * Math.min(1, (0.42 - t) / 0.02)
        * (Math.sin(W * f * t) + 0.35 * Math.sin(W * 2 * f * t) + 0.12 * Math.sin(W * 3 * f * t)));
    }
    if (bar >= 4) {
      for (let s = 0; s < 8; s++) {
        const f = hz(ch.notes[arp[(s + bar) % 8]] + 12);
        const pluck = (g) => (t) => g * Math.min(1, t / 0.003) * Math.exp(-t * 9) * Math.sin(W * f * t + 1.2 * Math.exp(-t * 14) * Math.sin(W * 2 * f * t));
        const pan = s % 2 ? 0.5 : -0.5;
        add(t0 + s * BEAT / 2, 0.6, pan, pluck(0.12));
        add(t0 + s * BEAT / 2 + 0.375, 0.6, -pan, pluck(0.04)); // echo
      }
    }
    for (let b = 0; b < 4; b++) {
      add(t0 + b * BEAT, 0.35, 0, (t) => 0.5 * Math.exp(-t * 11) * Math.min(1, t / 0.001) * Math.sin(W * (48 * t + 5.5 * (1 - Math.exp(-t * 32)))));
      if (b % 2) add(t0 + b * BEAT, 0.2, 0.1, (t) => 0.13 * Math.exp(-t * 24) * noise());
      let prev = 0;
      add(t0 + (b + 0.5) * BEAT, 0.09, 0.3, (t) => { const n = noise(); const v = n - prev; prev = n; return 0.055 * Math.exp(-t * 55) * v; });
    }
  }
  for (const c of [L, R]) for (let i = 0; i < N; i++) c[i] = 0.92 * Math.tanh(c[i] * 1.1);
  return encodeWav([L, R]);
}

function ensureBuiltins(musicDir) {
  fs.mkdirSync(musicDir, { recursive: true });
  for (const [name, make] of [['Click test.wav', clickTest], ['Demo loop.wav', demoLoop]]) {
    const file = path.join(musicDir, name);
    if (fs.existsSync(file)) continue;
    const tmp = path.join(musicDir, `.gen-${process.pid}.part`);
    fs.writeFileSync(tmp, make());
    fs.renameSync(tmp, file);
  }
}

module.exports = { ensureBuiltins };
