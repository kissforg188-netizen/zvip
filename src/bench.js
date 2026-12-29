// Temporary: runs the interpreter of calls once with real sound, on the live server. Remove afterwards.
import { openInterpreter } from './providers/interpreter.js';
import { speech, to16k } from './livecheck.js';

const TALK = [
  ['ko', '너의 목소리가 그냥 들리고, 통역돼서 들리고.'], ['ko', '그래서 목소리 두 개가 같이 들려.'], ['th', 'แต่แปลไม่ถูกเลย'], ['th', 'ตอนนี้โอเคแล้ว แต่ยังงงไปหมดเลย'],
  ['ko', '밥은 먹었어? 오늘 뭐 했어?'], ['th', 'กินแล้ว วันนี้อยู่บ้านทั้งวันเลย ขี้เกียจออกไปไหน'], ['ko', '나도 가고 싶은데 회사 때문에 못 가. 미안해.'],
  ['th', 'สิ้นเดือนหน้าเราจะบินไปหาที่ปูซาน มารับที่สนามบินได้ไหม'], ['ko', '아까 전화했는데 왜 안 받았어?'], ['th', 'อ๋อ เมื่อกี้อาบน้ำอยู่ ไม่ได้ยินเสียงโทรศัพท์'],
];
const wav = (pcm, rate = 16000) => { const h = Buffer.alloc(44); h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40); return Buffer.concat([h, pcm]); };
function phone(pcm, hot) {
  const out = Buffer.alloc(pcm.length), gain = hot ? 6 : 0.4; let low = 0, sum = 0;
  for (let i = 0; i < pcm.length; i += 2) sum += pcm.readInt16LE(i) ** 2;
  const noise = Math.sqrt(sum / (pcm.length / 2)) * gain * (hot ? 0.15 : 0.4);
  for (let i = 0; i < pcm.length; i += 2) { low = low * 0.7 + (Math.random() * 2 - 1) * 0.7; out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(pcm.readInt16LE(i) * gain + low * noise * 1.8))), i); }
  return out;
}

export async function bench(config, db, provider) {
  const { google, maxplus } = config, setup = 'bench7';
  if (!google.key || (await db.query('SELECT 1 FROM checks WHERE setup=$1', [setup])).length) return;
  await db.query('INSERT INTO checks (setup) VALUES ($1) ON CONFLICT DO NOTHING', [setup]);
  const log = (...x) => console.log(`b7 | ${x.join(' | ').replace(/\n+/g, ' / ').slice(0, 700)}`);
  const lines = { th: openInterpreter(google, { from: 'th', to: 'ko', speaker: { voice: 'male' }, log }), ko: openInterpreter(google, { from: 'ko', to: 'th', speaker: { voice: 'female' }, log }) };
  for (const [n, [from, text]] of TALK.entries()) {
    const to = from === 'th' ? 'ko' : 'th';
    try {
      const pcm = phone(await speech(maxplus, text, from === 'th' ? 'Orbit' : 'Capella'), n % 2), began = Date.now();
      const heard = await lines[from].hear(pcm), at = Date.now() - began; let first = 0; const all = [];
      const said = await lines[from].say(heard.text, { words() {}, sound(p) { first ||= Date.now() - began; all.push(p); } });
      const out = to16k(wav(Buffer.concat(all), 24000));
      const back = await provider.transcribe({ audio: wav(out), seconds: out.length / 32000, lang: to }).then((r) => r.text, (e) => e.code ?? e.message);
      log(n + 1, `TRUE ${text}`, `heard ${at} ms ${heard.text}`, `voice ${first} ms ${said.text}`, `voice heard as ${back}`);
    } catch (e) { log(n + 1, `TRUE ${text}`, `FAILED ${e.message}`); }
  }
  lines.th.close(); lines.ko.close(); log('DONE');
}
