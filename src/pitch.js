// How high a voice is, to tell a man from a woman sharing one phone. 16-bit 16 kHz sound in; the middle pitch in Hz, or 0 when there is too little voice.
const RATE = 8000, FRAME = 320, STEP = 160, LOW = Math.floor(RATE / 70), HIGH = Math.floor(RATE / 380);

export function pitch(pcm) {
  const n = Math.min(Math.floor(pcm.length / 4), RATE * 6), x = new Float32Array(n);
  let mean = 0;
  for (let i = 0; i < n; i++) mean += x[i] = pcm.readInt16LE(i * 4) + pcm.readInt16LE(i * 4 + 2);
  mean /= n || 1;
  const frames = [];
  for (let at = 0; at + FRAME + LOW < n; at += STEP) {
    let e = 0; for (let i = 0; i < FRAME; i++) e += (x[at + i] - mean) ** 2;
    frames.push([at, e]);
  }
  const loud = frames.map((f) => f[1]).sort((a, b) => b - a)[Math.floor(frames.length / 10)] * 0.1;
  const found = [];
  for (const [at, energy] of frames) {
    if (energy < loud || !energy) continue;
    const match = [];
    for (let lag = HIGH; lag <= LOW; lag++) {
      let sum = 0, other = 0;
      for (let i = 0; i < FRAME; i++) { const a = x[at + i] - mean, b = x[at + i + lag] - mean; sum += a * b; other += b * b; }
      match[lag] = sum / Math.sqrt(energy * other || 1);
    }
    const best = Math.max(...match.slice(HIGH));
    if (best < 0.6) continue;
    let lag = HIGH + 1; // the shortest repeat that fits nearly as well: longer ones are its multiples
    while (lag < LOW && !(match[lag] >= best * 0.88 && match[lag] >= match[lag - 1] && match[lag] >= match[lag + 1])) lag++;
    found.push(RATE / lag);
  }
  return found.length < 12 ? 0 : Math.round(found.sort((a, b) => a - b)[found.length >> 1]);
}

// The owner of the phone is assumed until a voice is clearly of the other kind. In between, it is whoever clearly spoke last:
// the account may say something else than the person holding the phone.
export const whoSpeaks = (hz, owner, last = owner) => (hz > 185 ? 'female' : hz && hz < 145 ? 'male' : last);
