// Hands raw microphone samples to the page in blocks of about 30 ms.
class Tap extends AudioWorkletProcessor {
  constructor() { super(); this.size = Math.round(sampleRate * 0.03); this.buffer = new Float32Array(this.size); this.at = 0; }
  process([input]) {
    const samples = input[0];
    if (samples) for (const s of samples) {
      this.buffer[this.at++] = s;
      if (this.at === this.size) { this.port.postMessage(this.buffer.slice()); this.at = 0; }
    }
    return true;
  }
}
registerProcessor('tap', Tap);
