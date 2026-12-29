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

// At most `size` jobs at once; the rest wait in line.
export function createGate(size) {
  const waiting = [];
  let busy = 0;
  return async function pass(job) {
    if (busy >= size) await new Promise((r) => waiting.push(r)); else busy++;
    try { return await job(); } finally { const next = waiting.shift(); if (next) next(); else busy--; }
  };
}
