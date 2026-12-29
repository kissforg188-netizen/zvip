// Video and the speaker's real voice between the two phones of a call. They go straight from phone to phone; the server only passes the first messages on.
export class Camera {
  // polite: gives way when both phones make an offer at the same moment. Exactly one side is polite.
  constructor({ polite, iceServers, send, onChange, onFailed, onVoice, onLink = () => {}, onEar = () => {} }) {
    Object.assign(this, { polite, iceServers, send, onChange, onFailed, onVoice, onLink, onEar, started: false, on: false, peerOn: false, facing: 'user', closed: false, tries: 0, got: {}, work: Promise.resolve() });
    this.mine = this.view(); this.theirs = this.view();
    this.ear = new Audio(); this.ear.autoplay = true;
    send({ joined: true });
  }
  view() {
    const v = document.createElement('video');
    Object.assign(v, { muted: true, autoplay: true, playsInline: true });
    return v;
  }
  connect() {
    if (this.pc) return this.pc;
    const pc = this.pc = new RTCPeerConnection({ iceServers: this.iceServers });
    pc.onicecandidate = ({ candidate }) => candidate && this.send({ candidate });
    pc.onnegotiationneeded = async () => {
      try {
        this.offering = true;
        await pc.setLocalDescription();
        this.send({ description: pc.localDescription });
      } catch (error) { if (pc === this.pc) console.error('camera offer', error); } finally { this.offering = false; }
    };
    pc.ontrack = () => this.collect();
    pc.onsignalingstatechange = () => this.collect();
    pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') this.again(); if (pc.connectionState === 'connected') this.tries = 0; if (/connected|failed/.test(pc.connectionState)) this.onLink(pc.connectionState); };
    return pc;
  }
  // Takes what the other phone sends. Asked for after every step, because Chrome does not always announce
  // a sound track when both phones add theirs at the same moment.
  collect() {
    if (this.closed || !this.pc) return;
    for (const { receiver: { track }, currentDirection } of this.pc.getTransceivers()) {
      if (!/recv/.test(currentDirection)) continue;
      const voice = track.kind === 'audio', player = voice ? this.ear : this.theirs;
      if (player.srcObject && this.got[track.kind] === track.id) continue;
      this.got[track.kind] = track.id;
      player.srcObject = new MediaStream([track]);
      this.play(); this.onChange();
      if (voice) this.onVoice(player.srcObject);
    }
  }
  // Another microphone, for example of earphones, in the middle of the call.
  changeVoice(track) {
    const old = this.voice; this.voice = track;
    this.pc?.getSenders().find((x) => x.track === old)?.replaceTrack(track).catch((error) => console.error('voice track', error));
  }
  // Nothing is offered before both phones are in the call: an offer to a page that is gone would be lost.
  // Only one phone makes the first offer. When both did, the way between them was sometimes never found.
  begin() {
    if (this.started) return;
    this.started = true;
    if (this.on) this.send({ camera: true });
    if (!this.polite) this.addMine();
    clearTimeout(this.watch);
    this.watch = setTimeout(() => { if (this.pc?.connectionState !== 'connected') this.again(); }, 12000);
  }
  addMine() {
    if (this.added) return;
    this.added = true;
    const pc = this.connect();
    if (this.voice) pc.addTrack(this.voice); else pc.addTransceiver('audio');
    if (this.on) this.sender = pc.addTrack(this.track);
  }
  reset() {
    clearTimeout(this.watch);
    this.pc?.close(); this.pc = null; this.sender = null; this.peerOn = false; this.started = this.added = this.offering = false; this.got = {};
    this.theirs.srcObject = this.ear.srcObject = null;
  }
  // The two phones could not reach each other: both start over, twice at most.
  again() {
    if (this.closed) return;
    if (this.tries++ >= 2) return this.onFailed(this.on || this.peerOn);
    this.reset(); this.send({ joined: true });
  }
  // The microphone's own track.
  speakWith(track) {
    if (this.voice === track) return;
    this.voice = track;
    if (this.added) this.connect().addTrack(track);
  }
  async capture() {
    return (await navigator.mediaDevices.getUserMedia({ video: { facingMode: this.facing, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 24, max: 30 } } })).getVideoTracks()[0];
  }
  async start() {
    const track = await this.capture();
    if (this.closed || this.on) return track.stop();
    this.track = track; this.on = true;
    this.mine.srcObject = new MediaStream([track]);
    if (this.added) this.sender = this.connect().addTrack(track);
    if (this.started) this.send({ camera: true });
    this.play(); this.onChange();
  }
  stop() {
    if (!this.on) return;
    this.on = false;
    this.track.stop(); this.mine.srcObject = null;
    if (this.sender) this.pc?.removeTrack(this.sender);
    this.sender = null;
    this.send({ camera: false });
    this.onChange();
  }
  async flip() {
    this.facing = this.facing === 'user' ? 'environment' : 'user';
    this.track.stop(); // phones open one camera at a time
    const track = await this.capture();
    if (!this.on) return track.stop();
    this.track = track;
    this.mine.srcObject = new MediaStream([track]);
    await this.sender?.replaceTrack(track);
    this.play(); this.onChange();
  }
  play() {
    for (const v of [this.mine, this.theirs]) if (v.srcObject) v.play().catch(() => {});
    if (this.ear.srcObject) this.ear.play().then(() => this.onEar(true), (error) => { if (error.name === 'NotAllowedError') this.onEar(false); }); // only a tap may start it
  }
  // Messages are handled one at a time, in the order they came.
  receive(data) {
    this.work = this.work.then(() => this.closed ? null : this.handle(data)).catch((error) => console.error('camera', error));
  }
  async handle({ description, candidate, camera, joined, ready }) {
    if (joined) { // the other phone opened the call again, so the old connection is gone
      this.reset();
      this.send({ ready: true });
    }
    if (joined || ready) this.begin();
    if (camera !== undefined) this.peerOn = !!camera;
    if (description) {
      const pc = this.connect();
      const clash = description.type === 'offer' && (this.offering || pc.signalingState !== 'stable');
      this.ignoring = clash && !this.polite;
      if (this.ignoring) return;
      await pc.setRemoteDescription(description);
      this.addMine();
      if (description.type === 'offer') { await pc.setLocalDescription(); this.send({ description: pc.localDescription }); }
    }
    if (candidate) {
      try { await this.connect().addIceCandidate(candidate); } catch (error) { if (!this.ignoring && this.pc.remoteDescription) throw error; }
    }
    this.onChange();
  }
  close() {
    this.closed = true; clearTimeout(this.watch);
    this.track?.stop(); this.pc?.close();
    this.mine.srcObject = this.theirs.srcObject = this.ear.srcObject = null;
  }
}
