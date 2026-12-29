// setTimeout that keeps its time while the page is hidden behind another tab. Pure helper, no DOM.
let worker = null, broken = false, last = 0;
const waiting = new Map();

function tick() {
  if (worker || broken) return worker;
  try {
    worker = new Worker(new URL('./ticker.js', import.meta.url));
    worker.onmessage = ({ data }) => { const f = waiting.get(data); waiting.delete(data); f?.(); };
    worker.onerror = () => { // everybody who waits goes on with the usual timer
      broken = true; worker = null;
      for (const [id, f] of waiting) { waiting.delete(id); setTimeout(f, 0); }
    };
  } catch { broken = true; }
  return worker;
}

/** Like setTimeout; returns a function that cancels it. */
export function later(f, ms) {
  const w = tick();
  if (!w) { const t = setTimeout(f, ms); return () => clearTimeout(t); }
  const id = ++last;
  waiting.set(id, f);
  w.postMessage([id, Math.max(0, ms)]);
  return () => waiting.delete(id);
}
export const sleep = (ms) => new Promise((r) => { later(r, ms); });
