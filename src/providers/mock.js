// Stand-in used without an API key and in tests: real phrases for the demo, no network, no cost.
const PHRASES = [
  { th: 'สวัสดีครับ วันนี้สะดวกคุยไหมครับ', ko: '안녕하세요, 오늘 통화 괜찮으세요?' },
  { th: 'ค่ะ สะดวกค่ะ', ko: '네, 괜찮아요!' },
  { th: 'ผมจะไปโซลวันศุกร์นี้ครับ', ko: '이번 주 금요일에 서울에 가요.' },
  { th: 'จริงเหรอคะ ถึงกี่โมงคะ', ko: '정말요? 몇 시에 도착하세요?' },
];

function beep(seconds = 0.6, rate = 16000) {
  const n = Math.round(seconds * rate);
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(i / rate * 2 * Math.PI * 440) * 4000), 44 + i * 2);
  return b;
}

export function createMock() {
  let turn = 0;
  return {
    name: 'mock',
    async translate({ text, from, to }) {
      const hit = PHRASES.find((p) => p[from] === text);
      return { text: hit?.[to] ?? `[${to}] ${text}`, model: 'mock', units: text.length, unit: 'char', cost: 0 };
    },
    async transcribe({ lang, seconds }) {
      const p = PHRASES[turn++ % PHRASES.length];
      return { text: p[lang] ?? 'Hello', model: 'mock', units: seconds, unit: 'second', cost: 0 };
    },
    async speak({ text }) {
      return { audio: beep(), mime: 'audio/wav', model: 'mock', units: text.length, unit: 'char', cost: 0 };
    },
  };
}
