// Video between the two phones of a call. It goes straight from phone to phone; the server only passes the first messages on.
export class Camera {
  // polite: gives way when both phones make an offer at the same moment. Exactly one side is polite.
  constructor({ polite, iceServers, send, onChange, onFailed }) {
    Object.assign(this, { polite, iceServers, send, onChange, onFailed, on: false, peerOn: false, facing: 'user', closed: false, work: Promise.resolve() });
    this.mine = this.view(); this.theirs = this.view();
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
    pc.ontrack = ({ track }) => { this.theirs.srcObject = new MediaStream([track]); this.play(); this.onChange(); };
    pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') this.onFailed(); };
    return pc;
  }
  async capture() {
    return (await navigator.mediaDevices.getUserMedia({ video: { facingMode: this.facing, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 24, max: 30 } } })).getVideoTracks()[0];
  }
  async start() {
    const track = await this.capture();
    if (this.closed || this.on) return track.stop();
    this.track = track; this.on = true;
    this.mine.srcObject = new MediaStream([track]);
    this.sender = this.connect().addTrack(track);
    this.send({ camera: true });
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
  play() { for (const v of [this.mine, this.theirs]) if (v.srcObject) v.play().catch(() => {}); }
  // Messages are handled one at a time, in the order they came.
  receive(data) {
    this.work = this.work.then(() => this.closed ? null : this.handle(data)).catch((error) => console.error('camera', error));
  }
  async handle({ description, candidate, camera, joined }) {
    if (joined) { // the other phone opened the call again, so the old connection is gone
      this.pc?.close(); this.pc = null; this.sender = null; this.peerOn = false; this.theirs.srcObject = null;
      if (this.on) { this.sender = this.connect().addTrack(this.track); this.send({ camera: true }); }
    }
    if (camera !== undefined) this.peerOn = !!camera;
    if (description) {
      const pc = this.connect();
      const clash = description.type === 'offer' && (this.offering || pc.signalingState !== 'stable');
      this.ignoring = clash && !this.polite;
      if (this.ignoring) return;
      await pc.setRemoteDescription(description);
      if (description.type === 'offer') { await pc.setLocalDescription(); this.send({ description: pc.localDescription }); }
    }
    if (candidate) {
      try { await this.connect().addIceCandidate(candidate); } catch (error) { if (!this.ignoring) throw error; }
    }
    this.onChange();
  }
  close() {
    this.closed = true;
    this.track?.stop(); this.pc?.close();
    this.mine.srcObject = this.theirs.srcObject = null;
  }
}
