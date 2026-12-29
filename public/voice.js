// Finds sentences in microphone sound, and plays translated speech in order.
const START_BLOCKS = 4;      // ~120 ms of voice starts a sentence
const END_SILENCE = 0.6;     // seconds of quiet that end it
const PRE_ROLL = 0.3;        // seconds kept from before the start, so the first sound is not cut
const LONG = 7, SHORT_SILENCE = 0.3; // after this many seconds a shorter pause is enough, so the listener does not wait
const MAX_SECONDS = 14;
const RATE = 16000;

export class SentenceDetector {
  constructor(sampleRate, onSentence, onTalking = () => {}) {
    Object.assign(this, { sampleRate, onSentence, onTalking, noise: 0.004, recent: [], turn: 0 });
    this.reset();
  }
  reset() { this.pre = []; this.blocks = []; this.loud = 0; this.quiet = 0; this.talking = false; }
  // `floor`: how loud speech must at least be to start a sentence, while the other person's voice may leak into the microphone.
  push(block, floor = 0) {
    const seconds = block.length / this.sampleRate;
    let sum = 0;
    for (const s of block) sum += s * s;
    const level = Math.sqrt(sum / block.length);
    // A noisy room: speech always has gaps, so the quietest tenth of the last 3 seconds is the room itself.
    this.recent.push(level);
    if (this.recent.length * seconds > 3) {
      this.recent.shift();
      if (++this.turn % 10 === 0) this.noise = [...this.recent].sort((a, b) => a - b)[Math.floor(this.recent.length / 10)];
    }
    const threshold = Math.min(0.15, Math.max(0.012, this.noise * 3));
    const voiced = level > (this.talking ? threshold * 0.7 : Math.max(threshold, floor));
    if (!this.talking) {
      this.pre.push(block);
      while (this.pre.length * seconds > PRE_ROLL + START_BLOCKS * seconds) this.pre.shift();
      this.loud = voiced ? this.loud + 1 : 0;
      if (this.loud >= START_BLOCKS) { this.talking = true; this.blocks = this.pre; this.pre = []; this.quiet = 0; this.onTalking(true); }
      return;
    }
    this.blocks.push(block);
    this.quiet = voiced ? 0 : this.quiet + seconds;
    const length = this.blocks.length * seconds;
    if (this.quiet >= (length > LONG ? SHORT_SILENCE : END_SILENCE) || length >= MAX_SECONDS) this.finish();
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

export class CallAudio {
  // onBlocked(true): the phone keeps the sound system stopped, and only a tap can start it (see wake).
  constructor({ onSentence, onTalking, onPlaying, onWaiting = () => {}, onSound = () => {}, onBlocked = () => {}, onMic = () => {} }) {
    Object.assign(this, { onSentence, onTalking, onPlaying, onWaiting, onSound, onBlocked, onMic, peerUntil: 0, holds: 0, muted: false, busy: false, queue: Promise.resolve(), closed: false, blocks: 0, blocked: false, turns: 0, mic: 0, real: 0, played: 0 });
    try { navigator.audioSession.type = 'play-and-record'; } catch { /* only Safari has it */ }
    // Phones only allow sound that a tap started: this constructor must run inside a tap.
    this.context = new AudioContext();
    this.context.resume().catch(() => {});
    if (canSpeak) { speechSynthesis.getVoices(); speechSynthesis.speak(new SpeechSynthesisUtterance('')); }
  }
  // While translated speech plays the microphone is closed, so the phone never translates itself.
  get playing() { return this.busy; }
  set playing(on) { this.busy = on; this.openMic(); }
  openMic() { if (this.live) this.live.enabled = !this.muted && !this.busy; }
  // Live translation: the microphone is sent all the time, silence too, in pieces of about 120 ms.
  liveTo(send) { this.sendLive = send; this.pieces = []; }
  piece(block) {
    this.pieces.push(this.muted || this.playing ? new Float32Array(block.length) : block); // never translate the phone's own sound
    if (this.pieces.length < 4) return;
    this.sendLive(new Uint8Array(toWav(this.pieces, this.context.sampleRate), 44));
    this.pieces = [];
  }
  // The translated voice as it comes: 16-bit sound at 24 kHz, each piece right after the one before.
  playLive(data, text) {
    if (this.closed) return;
    if (this.context.state !== 'running') return void this.context.resume().catch(() => {}); // see check
    if (this.held || (!this.playing && this.detector?.talking)) { // let me finish my sentence first, eight seconds at most
      this.held ??= [];
      this.held.push([data, text]);
      this.holding ??= setInterval(() => {
        if (!this.closed && this.detector?.talking && ++this.holds < 80) return;
        clearInterval(this.holding); this.holding = null; this.holds = 0;
        const held = this.held ?? []; this.held = null;
        if (this.detector?.talking) this.detector.finish();
        for (const [d, t] of held) this.playLive(d, t);
      }, 100);
      return;
    }
    const pcm = new Int16Array(data), sound = this.context.createBuffer(1, pcm.length, 24000), out = sound.getChannelData(0);
    let sum = 0;
    for (let i = 0; i < pcm.length; i++) { out[i] = pcm[i] / 32768; sum += out[i] * out[i]; }
    const now = this.context.currentTime, silent = Math.sqrt(sum / pcm.length) < 0.004;
    if (silent && this.until > now + 0.3) return; // Google sends its silences too: leaving them out catches up after a slow moment
    const source = this.context.createBufferSource();
    source.buffer = sound; source.connect(this.context.destination);
    this.until = Math.max(now + 0.1, this.until ?? 0);
    source.start(this.until); this.until += sound.duration;
    (this.sounding ??= new Set()).add(source); source.onended = () => this.sounding.delete(source);
    if (silent) return;
    this.played += sound.duration;
    if (!this.playing) { if (this.detector?.talking) this.detector.finish(); this.playing = true; this.onSound('live translation'); }
    this.onPlaying(text());
    clearTimeout(this.quiet);
    this.quiet = setTimeout(() => { this.playing = false; this.detector?.reset(); this.onPlaying(null); }, (this.until - now) * 1000 + 300);
  }
  // Stops the translated voice at once, when the listener would rather read.
  hush() {
    this.held = null; clearTimeout(this.quiet); this.until = 0;
    for (const s of this.sounding ?? []) s.stop();
    this.sounding?.clear(); this.stopPlaying?.();
    if (canSpeak) speechSynthesis.cancel();
    if (this.playing) { this.playing = false; this.detector?.reset(); this.onPlaying(null); }
  }
  async listen() {
    await this.takeMic();
    if (this.closed) return;
    await this.wire();
    this.seen = 0; this.still = 0;
    this.guard = setInterval(() => this.check(), 1000);
    this.inputs = await this.microphones();
    navigator.mediaDevices.addEventListener?.('devicechange', this.onDevices = () => { clearTimeout(this.changed); this.changed = setTimeout(() => this.devices(), 1200); });
  }
  async takeMic() {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    if (this.closed) return stream.getTracks().forEach((t) => t.stop());
    this.stream?.getTracks().forEach((t) => { t.onended = null; t.stop(); });
    this.stream = stream;
    this.live = stream.getAudioTracks()[0]; // also what the other phone hears, as in an ordinary call
    this.live.onended = () => this.changeMic('the microphone went away');
    this.openMic();
  }
  microphones() { return navigator.mediaDevices.enumerateDevices().then((all) => all.filter((d) => d.kind === 'audioinput').map((d) => d.deviceId).sort().join(), () => ''); }
  // Earphones were put on or taken off: the microphone of before may be silent or far away, so it is opened again.
  async devices() {
    const now = await this.microphones();
    if (this.closed || now === this.inputs) return;
    this.inputs = now;
    await this.changeMic('earphones changed');
  }
  async changeMic(why) {
    if (this.closed || this.changing) return;
    this.changing = true;
    try {
      await this.takeMic();
      if (this.closed) return;
      await this.renew();
      this.onMic(this.live);
      this.onSound(`${why}: now ${this.context.sampleRate} Hz, microphone at ${this.live.getSettings?.().sampleRate ?? '?'} Hz`);
    } catch (error) { this.onSound(`${why}, no new microphone: ${error.name}`); } finally { this.changing = false; }
  }
  // Joins the microphone to the sound system.
  async wire() {
    const { context } = this;
    await context.audioWorklet.addModule('/recorder-worklet.js');
    if (this.closed || context !== this.context) return;
    const tap = new AudioWorkletNode(context, 'tap', { numberOfOutputs: 0 });
    this.detector = new SentenceDetector(context.sampleRate, this.onSentence, this.onTalking);
    tap.port.onmessage = ({ data }) => {
      if (context !== this.context) return;
      this.blocks++;
      for (let i = 0; i < data.length; i += 8) this.mic = Math.max(this.mic, Math.abs(data[i]));
      if (this.sendLive && !this.closed) this.piece(data);
      if (this.muted || this.playing || this.closed) return;
      // The phone takes most of the other person's voice out of the microphone. What is left must not start a sentence, but I may talk over them.
      this.detector.push(data, this.hearsPeer() ? Math.max(0.03, this.peerLevel * 0.35) : 0);
    };
    context.createMediaStreamSource(this.stream).connect(tap);
    if (this.voice) this.hear(this.voice);
  }
  // Phones stop the sound system when the microphone opens, another app rings or the screen locks, and then
  // nothing is heard or sent. Looked at every second: woken up first, then built again, then the person is asked to tap.
  check() {
    if (this.closed) return;
    this.hearsPeer();
    if (++this.turns % 10 === 0) { // what this phone really picked up and gave out, for finding out why someone hears nothing
      this.onSound(`10 s: microphone ${this.mic.toFixed(3)}, real voice in ${this.real.toFixed(3)}, translation played ${this.played.toFixed(1)} s, sound ${this.context.state}`);
      this.mic = this.real = this.played = 0;
    }
    const moving = this.blocks > this.seen;
    this.seen = this.blocks;
    if (moving) {
      if (this.still) this.onSound(`sound system runs again (${this.context.sampleRate} Hz)`);
      this.still = 0;
      if (this.blocked) { this.blocked = false; this.onBlocked(false); }
      return;
    }
    this.still++;
    if (this.still === 1) this.onSound(`sound system is ${this.context.state}, microphone ${this.live.readyState}${this.live.muted ? ' muted' : ''}`);
    this.context.resume().catch(() => {});
    if (this.still === 2 || this.still % 10 === 0) this.renew();
    if (this.still >= 3 && !this.blocked) { this.blocked = true; this.onSound('needs a tap'); this.onBlocked(true); }
  }
  renew() {
    const old = this.context;
    this.context = new AudioContext(); this.until = 0;
    this.context.resume().catch(() => {});
    old.close().catch(() => {});
    return this.wire().catch((error) => this.onSound(`rebuild failed: ${error.message}`));
  }
  // Runs inside a tap.
  wake() { this.still = 0; return this.renew(); }
  // The other person's real voice, played by the page itself. Here it is only measured.
  hear(stream) {
    this.voice = stream;
    this.peer?.disconnect();
    this.peer = this.context.createMediaStreamSource(stream);
    this.meter = this.context.createAnalyser(); this.meter.fftSize = 1024;
    this.peer.connect(this.meter);
    this.level = new Float32Array(this.meter.fftSize);
  }
  hearsPeer() {
    if (!this.meter) return false;
    this.meter.getFloatTimeDomainData(this.level);
    const loud = Math.sqrt(this.level.reduce((sum, s) => sum + s * s, 0) / this.level.length);
    this.real = Math.max(this.real, loud);
    if (performance.now() >= this.peerUntil) this.peerLevel = 0;
    if (loud > 0.006 && !this.peerSilent) { this.peerUntil = performance.now() + 350; this.peerLevel = Math.max(loud, (this.peerLevel ?? 0) * 0.98); }
    return performance.now() < this.peerUntil;
  }
  mute(on) {
    if (on && this.detector?.talking) this.detector.finish();
    this.muted = on; this.openMic();
    this.detector?.reset();
  }
  // Says one translated sentence. `phone`: use the phone's own voice, which starts at once.
  // `fetchUrl` asks the server for a voice: the choice for phones without this language.
  say({ text, lang, phone, male, fetchUrl }) {
    const found = phone ? findVoice(lang, male) : null, spare = () => findVoice(lang, male);
    // Three sentences behind already: the phone's voice starts at once and catches up.
    const voice = found ?? (this.behind >= 3 ? spare() : null);
    const load = () => fetchUrl().then((url) => url && fetch(url)).then((res) => { if (!res) return null; if (!res.ok) throw new Error(`audio ${res.status}`); return res.arrayBuffer(); });
    const early = voice ? null : load(); // made while the sentence before is still playing
    early?.catch(() => {});
    this.behind = (this.behind ?? 0) + 1;
    this.onWaiting(1, text);
    let waiting = true, streamed = false;
    const ready = () => { if (waiting) { waiting = false; this.behind--; this.onWaiting(-1); } };
    this.queue = this.queue.then(async () => {
      if (early && !await early.catch(() => 1)) { streamed = true; return; } // it came over the open line instead, see playLive
      for (let i = 0; i < 80 && this.detector?.talking && !this.closed; i++) await new Promise((r) => setTimeout(r, 100)); // let me finish my sentence first
      if (this.closed) return;
      const start = () => { if (this.detector?.talking) this.detector.finish(); this.playing = true; ready(); this.onPlaying(text); };
      if (voice) {
        start();
        if (await this.speak(text, lang, voice)) return this.onSound('phone voice');
        this.playing = false; this.onPlaying(null);
        if (this.closed) return;
      }
      let data;
      try { data = await (early ?? load()); } catch (error) { // no voice came from the server: better the phone's than silence
        if (this.closed || voice || !spare()) throw error;
        start();
        await this.speak(text, lang, spare());
        return this.onSound('phone voice, the server had none');
      }
      if (this.closed) return;
      // iPhones pause the sound system when the microphone opens or another app rings; wake it before playing.
      if (this.context.state !== 'running') await Promise.race([this.context.resume().catch(() => {}), new Promise((r) => setTimeout(r, 800))]);
      if (this.closed) return;
      if (this.context.state === 'running') await this.playBuffer(await this.context.decodeAudioData(data), start);
      else await this.playFile(data, start);
    }).then(() => this.playing && !streamed && new Promise((r) => setTimeout(r, 200))) // let the room go quiet
      .catch((error) => { if (!this.closed) { console.error('playback', error); this.onSound(`failed: ${error.name} ${error.message}`); } }).finally(() => {
        ready();
        if (streamed) return;
        this.playing = false;
        this.detector?.reset();
        this.onPlaying(null);
      });
  }
  playBuffer(sound, start) {
    return new Promise((resolve) => {
      const source = this.context.createBufferSource();
      source.buffer = sound;
      source.connect(this.context.destination);
      const late = setTimeout(() => { this.onSound('stuck'); resolve(); }, sound.duration * 1000 + 3000); // never wait forever for a paused phone
      this.stopPlaying = () => { clearTimeout(late); resolve(); };
      source.onended = () => { this.onSound('voice'); this.stopPlaying(); };
      start();
      source.start();
    });
  }
  async playFile(data, start) {
    const url = URL.createObjectURL(new Blob([data]));
    const player = new Audio(url);
    try {
      await player.play();
      start();
      await new Promise((resolve) => { this.stopPlaying = () => { player.pause(); resolve(); }; player.onended = player.onerror = resolve; });
      this.onSound('voice as file');
    } finally { URL.revokeObjectURL(url); }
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
    this.closed = true; clearTimeout(this.quiet); clearTimeout(this.changed);
    if (this.onDevices) navigator.mediaDevices.removeEventListener('devicechange', this.onDevices);
    if (this.live) this.live.onended = null;
    this.stopPlaying?.();
    if (canSpeak) speechSynthesis.cancel();
    clearInterval(this.guard);
    this.stream?.getTracks().forEach((t) => t.stop());
    this.context.close().catch(() => {});
  }
}
