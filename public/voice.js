// Finds sentences in microphone sound, and plays translated speech in order.
const START_BLOCKS = 4;      // ~120 ms of voice starts a sentence
const END_SILENCE = 0.8;     // seconds of quiet that end it
const PRE_ROLL = 0.3;        // seconds kept from before the start, so the first sound is not cut
const MAX_SECONDS = 25;
const RATE = 16000;

export class SentenceDetector {
  constructor(sampleRate, onSentence, onTalking = () => {}) {
    Object.assign(this, { sampleRate, onSentence, onTalking, noise: 0.004 });
    this.reset();
  }
  reset() { this.pre = []; this.blocks = []; this.loud = 0; this.quiet = 0; this.talking = false; }
  push(block) {
    const seconds = block.length / this.sampleRate;
    let sum = 0;
    for (const s of block) sum += s * s;
    const level = Math.sqrt(sum / block.length);
    const threshold = Math.max(0.012, this.noise * 3);
    const voiced = level > (this.talking ? threshold * 0.7 : threshold);
    if (!this.talking) {
      if (!voiced) this.noise = this.noise * 0.95 + level * 0.05;
      this.pre.push(block);
      while (this.pre.length * seconds > PRE_ROLL + START_BLOCKS * seconds) this.pre.shift();
      this.loud = voiced ? this.loud + 1 : 0;
      if (this.loud >= START_BLOCKS) { this.talking = true; this.blocks = this.pre; this.pre = []; this.quiet = 0; this.onTalking(true); }
      return;
    }
    this.blocks.push(block);
    this.quiet = voiced ? 0 : this.quiet + seconds;
    if (this.quiet >= END_SILENCE || this.blocks.length * seconds >= MAX_SECONDS) this.finish();
  }
  finish() {
    const { blocks, sampleRate } = this;
    this.reset();
    this.onTalking(false);
    this.onSentence(toWav(blocks, sampleRate));
  }
}

export function toWav(blocks, sampleRate) {
  const total = blocks.reduce((n, b) => n + b.length, 0);
  const all = new Float32Array(total);
  let at = 0;
  for (const b of blocks) { all.set(b, at); at += b.length; }
  const ratio = sampleRate / RATE;
  const n = Math.floor(total / ratio);
  const view = new DataView(new ArrayBuffer(44 + n * 2));
  const text = (o, s) => [...s].forEach((c, i) => view.setUint8(o + i, c.charCodeAt(0)));
  text(0, 'RIFF'); view.setUint32(4, 36 + n * 2, true); text(8, 'WAVEfmt '); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, RATE, true); view.setUint32(28, RATE * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, 'data'); view.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) { // average the samples that fold into one, which also softens aliasing
    const from = Math.floor(i * ratio), to = Math.max(from + 1, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = from; j < to; j++) sum += all[j] ?? 0;
    view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, sum / (to - from))) * 32767, true);
  }
  return view.buffer;
}

export class CallAudio {
  constructor({ onSentence, onTalking, onPlaying }) {
    Object.assign(this, { onSentence, onTalking, onPlaying, muted: false, playing: false, queue: Promise.resolve(), closed: false });
    // Phones only allow sound that a tap started: this constructor must run inside a tap.
    this.context = new AudioContext();
    this.context.resume();
  }
  async listen() {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    if (this.closed) return stream.getTracks().forEach((t) => t.stop());
    this.stream = stream;
    await this.context.audioWorklet.addModule('/recorder-worklet.js');
    if (this.closed) return;
    const tap = new AudioWorkletNode(this.context, 'tap', { numberOfOutputs: 0 });
    this.detector = new SentenceDetector(this.context.sampleRate, this.onSentence, this.onTalking);
    // While translated speech plays the microphone is ignored, so the phone never translates itself.
    tap.port.onmessage = ({ data }) => { if (!this.muted && !this.playing && !this.closed) this.detector.push(data); };
    this.context.createMediaStreamSource(stream).connect(tap);
  }
  mute(on) {
    if (on && this.detector?.talking) this.detector.finish();
    this.muted = on;
    this.detector?.reset();
  }
  play(url, info) {
    this.queue = this.queue.then(async () => {
      if (this.closed) return;
      const res = await fetch(url);
      if (!res.ok) return;
      const sound = await this.context.decodeAudioData(await res.arrayBuffer());
      if (this.closed) return;
      if (this.detector?.talking) this.detector.finish();
      this.playing = true;
      this.onPlaying(info);
      await new Promise((resolve) => {
        const source = this.context.createBufferSource();
        source.buffer = sound;
        source.connect(this.context.destination);
        source.onended = resolve;
        this.stopPlaying = resolve;
        source.start();
      });
      await new Promise((r) => setTimeout(r, 200)); // let the room go quiet
    }).catch((error) => console.error('playback', error)).finally(() => {
      this.playing = false;
      this.detector?.reset();
      this.onPlaying(null);
    });
  }
  close() {
    this.closed = true;
    this.stopPlaying?.();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.context.close();
  }
}
