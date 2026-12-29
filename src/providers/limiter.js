import { AppError } from '../billing.js';

// Sliding one-minute window. Waits its turn, but gives up quickly: late speech is useless on a call.
export function createLimiter(perMinute, { maxWaitMs = 8000, now = Date.now } = {}) {
  const starts = [];
  return async function take() {
    const deadline = now() + maxWaitMs;
    for (;;) {
      const t = now();
      while (starts.length && starts[0] <= t - 60_000) starts.shift();
      if (starts.length < perMinute) { starts.push(t); return; }
      const wait = starts[0] + 60_000 - t;
      if (t + wait > deadline) throw new AppError('busy', 503);
      await new Promise((r) => setTimeout(r, wait + 5));
    }
  };
}

// At most `size` jobs at once; the rest wait in line. Jobs marked `later` let the others go first and always leave
// one place free, so that making a voice never holds up hearing the next sentence.
export function createGate(size) {
  const first = [], after = [];
  let busy = 0, slow = 0;
  const next = () => {
    while (busy < size) {
      if (first.length) { busy++; first.shift()(); }
      else if (after.length && slow < Math.max(1, size - 1)) { busy++; slow++; after.shift()(); }
      else return;
    }
  };
  return async function pass(job, later = false) {
    await new Promise((r) => { (later ? after : first).push(r); next(); });
    try { return await job(); } finally { busy--; if (later) slow--; next(); }
  };
}
