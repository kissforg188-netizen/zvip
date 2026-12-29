// Finds sentences in microphone sound, and plays translated speech in order.
const START_BLOCKS = 4;      // ~120 ms of voice starts a sentence
const END_SILENCE = 0.6;     // seconds of quiet that end it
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

const canSpeak = 'speechSynthesis' in globalThis;
// Names of the Thai and Korean voices that come with phones and computers. Unknown names count as either.
const MALE = /niwat|injoon|minsu|male|bongjin|gookmin/i;
const FEMALE = /kanya|narisa|premwadee|achara|yuna|sora|suhyun|heami|sunhi|female/i;
export function findVoice(lang, male, voices = canSpeak ? speechSynthesis.getVoices() : []) {
  const score = (v) => (v.localService ? 2 : 0) + (FEMALE.test(v.name) ? (male ? -1 : 1) : MALE.test(v.name) ? (male ? 1 : -1) : 0);
  return voices.filter((v) => v.lang.toLowerCase().split(/[-_]/)[0] === lang).sort((a, b) => score(b) - score(a))[0] ?? null;
}

export const fits = (voice, male) => (male ? !FEMALE.test(voice.name) && MALE.test(voice.name) : FEMALE.test(voice.name));

export class CallAudio {
  constructor({ onSentence, onTalking, onPlaying }) {
    Object.assign(this, { onSentence, onTalking, onPlaying, muted: false, playing: false, queue: Promise.resolve(), closed: false });
    // Phones only allow sound that a tap started: this constructor must run inside a tap.
    this.context = new AudioContext();
    this.context.resume();
    if (canSpeak) { speechSynthesis.getVoices(); speechSynthesis.speak(new SpeechSynthesisUtterance('')); }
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
  // Says one translated sentence. `phone`: 'any' uses the phone's own voice, which starts at once, 'fitting' only
  // when it is known to have the speaker's gender, false never.
  // `fetchUrl` asks the server for a voice: the choice for phones without this language.
  say({ text, lang, phone, male, fetchUrl }) {
    const found = phone ? findVoice(lang, male) : null;
    const voice = found && (phone === 'any' || fits(found, male)) ? found : null;
    const load = () => fetchUrl().then((url) => fetch(url)).then((res) => { if (!res.ok) throw new Error(`audio ${res.status}`); return res.arrayBuffer(); });
    const early = voice ? null : load(); // made while the sentence before is still playing
    early?.catch(() => {});
    this.queue = this.queue.then(async () => {
      for (let i = 0; i < 80 && this.detector?.talking && !this.closed; i++) await new Promise((r) => setTimeout(r, 100)); // let me finish my sentence first
      if (this.closed) return;
      const start = () => { if (this.detector?.talking) this.detector.finish(); this.playing = true; this.onPlaying(text); };
      if (voice) {
        start();
        if (await this.speak(text, lang, voice)) return;
        this.playing = false; this.onPlaying(null);
        if (this.closed) return;
      }
      const sound = await this.context.decodeAudioData(await (early ?? load()));
      if (this.closed) return;
      start();
      await new Promise((resolve) => {
        const source = this.context.createBufferSource();
        source.buffer = sound;
        source.connect(this.context.destination);
        source.onended = resolve;
        this.stopPlaying = resolve;
        source.start();
      });
    }).then(() => this.playing && new Promise((r) => setTimeout(r, 200))) // let the room go quiet
      .catch((error) => console.error('playback', error)).finally(() => {
        this.playing = false;
        this.detector?.reset();
        this.onPlaying(null);
      });
  }
  // True once said. False when the phone never started, so the server's voice can take over.
  speak(text, lang, voice) {
    return new Promise((resolve) => {
      const line = this.line = new SpeechSynthesisUtterance(text); // kept: Chrome drops events of a collected one
      line.voice = voice; line.lang = voice.lang || lang;
      let started = false;
      const done = (ok) => { clearTimeout(silent); clearTimeout(stuck); if (!ok) speechSynthesis.cancel(); resolve(ok); };
      const silent = setTimeout(() => { if (!started) done(false); }, 2500);
      const stuck = setTimeout(() => { speechSynthesis.cancel(); done(true); }, 5000 + text.length * 300); // some phones never report the end
      line.onstart = () => { started = true; };
      line.onend = () => done(true);
      line.onerror = () => done(started);
      this.stopPlaying = () => done(started);
      speechSynthesis.speak(line);
    });
  }
  close() {
    this.closed = true;
    this.stopPlaying?.();
    if (canSpeak) speechSynthesis.cancel();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.context.close();
  }
}
