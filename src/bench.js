// Temporary: tries the new way of hearing, and ways to make a voice, on the live server, once. Remove after choosing.
import { speech } from './livecheck.js';
import { createGoogle, readAloud } from './providers/google.js';

const TALK = [
  ['ko', '너의 목소리가 그냥 들리고, 통역돼서 들리고.'], ['ko', '그래서 네 목소리하고 두 개가 들려.'], ['ko', '빅토리아하고'], ['th', 'แต่แปลไม่ถูกเลย'],
  ['th', 'ได้ยินเสียงอะไร ได้ยินเสียงแล้ว'], ['th', 'ตอนนี้โอเคแล้ว แต่ยังงงไปหมดเลย'], ['ko', '밥은 먹었어? 오늘 뭐 했어?'], ['th', 'กินแล้ว วันนี้อยู่บ้านทั้งวันเลย ขี้เกียจออกไปไหน'],
  ['ko', '나도 가고 싶은데 회사 때문에 못 가. 미안해.'], ['th', 'ไม่เป็นไร ไว้คราวหน้าค่อยเจอกันก็ได้ คิดถึงนะ'], ['ko', '아까 전화했는데 왜 안 받았어?'], ['th', 'อ๋อ เมื่อกี้อาบน้ำอยู่ ไม่ได้ยินเสียงโทรศัพท์'],
];
export const wav = (pcm) => { const h = Buffer.alloc(44); h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(16000, 24); h.writeUInt32LE(32000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40); return Buffer.concat([h, pcm]); };
// A phone in a room: noise about 8 dB under the voice, and for every second line far too loud, as one real phone was.
function phone(pcm, hot) {
  const out = Buffer.alloc(pcm.length), gain = hot ? 6 : 0.4; let low = 0, sum = 0;
  for (let i = 0; i < pcm.length; i += 2) sum += pcm.readInt16LE(i) ** 2;
  const noise = Math.sqrt(sum / (pcm.length / 2)) * gain * (hot ? 0.15 : 0.4);
  for (let i = 0; i < pcm.length; i += 2) { low = low * 0.7 + (Math.random() * 2 - 1) * 0.7; out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(pcm.readInt16LE(i) * gain + low * noise * 1.8))), i); }
  return out;
}

export async function bench(config, db, provider) {
  const { google, maxplus } = config, setup = 'bench5';
  if (!google.key || (await db.query('SELECT 1 FROM checks WHERE setup=$1', [setup])).length) return;
  await db.query('INSERT INTO checks (setup) VALUES ($1) ON CONFLICT DO NOTHING', [setup]);
  const log = (...x) => console.log(`b5 | ${x.join(' | ').replace(/\n+/g, ' / ').slice(0, 700)}`);
  const run = async (name, fn) => { const t = Date.now(); try { const v = await fn(); log(name, `${Date.now() - t} ms`, v); } catch (e) { log(name, `${Date.now() - t} ms`, `FAILED ${e.message}`); } };
  const ear = createGoogle(google, { cost: 0, log: (x) => log(x) });

  const voices = (async () => {
    for (const [lang, text] of [['ko', '화난 거 아니야. 그냥 좀 삐진 거지.'], ['th', 'กินข้าวหรือยัง วันนี้ทำอะไรบ้าง'], ['ko', '지금 뭐 하고 있어?'], ['th', 'ขอโทษนะ เพราะงานที่บริษัทเลยไปไม่ได้']]) {
      for (const model of ['gemini-4-live', 'gemini-3.8-live']) await run(`voice ${lang} ${model}`, async () => { const r = await readAloud(google, { model, voice: 'Kore', text, lang }); return `first ${r.first}, all ${r.all}, sound ${(r.pcm.length / 48).toFixed(0)} ms | ${text} => ${r.said}`; });
      await run(`voice ${lang} maxplus`, async () => `${(await provider.speak({ text, voice: 'female', lang })).audio.length} bytes`);
      await run(`voice ${lang} 3.8 lite tts`, async () => {
        const t = Date.now(), res = await fetch(`${google.api}/interactions`, { method: 'POST', headers: { 'x-goog-api-key': google.key, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20_000), body: JSON.stringify({ model: 'gemini-3.8-flash-lite-tts', stream: true, input: [{ type: 'user_input', content: [{ type: 'text', text }] }], response_format: { type: 'audio' }, generation_config: { speech_config: [{ voice: 'Kore' }] } }) });
        if (!res.ok) throw new Error(`${res.status} ${(await res.text()).replace(/\s+/g, ' ').slice(0, 300)}`);
        let first = 0, all = ''; for await (const p of res.body) { all += Buffer.from(p).toString(); if (!first && all.length > 3000) first = Date.now() - t; }
        return `first ${first} | ${all.replace(/[A-Za-z0-9+/=]{80,}/g, '#').slice(0, 420)}`;
      });
    }
  })();
  const context = [], NAMES = { th: 'Thai', ko: 'Korean' };
  for (const [n, [from, text]] of TALK.entries()) {
    const to = from === 'th' ? 'ko' : 'th';
    let pcm;
    try { pcm = phone(await speech(maxplus, text, from === 'th' ? 'Orbit' : 'Capella'), n % 2); } catch (e) { log('no speech', e.message); continue; }
    await run(`turn ${n + 1} ${from}`, async () => {
      const r = await ear.turn({ audio: wav(pcm), seconds: pcm.length / 32000, from, to, speaker: { voice: from === 'th' ? 'male' : 'female' }, context: context.slice(-6) });
      context.push(`${NAMES[from]} speaker: ${r.text}`);
      return `TRUE ${text} | HEARD ${r.text} | ${r.translation} | ${r.model}`;
    });
  }
  await run('noise only', async () => { const b = Buffer.alloc(64000); for (let i = 0; i < b.length; i += 2) b.writeInt16LE(Math.round((Math.random() - 0.5) * 3000), i); return JSON.stringify(await ear.turn({ audio: wav(b), seconds: 2, from: 'th', to: 'ko', speaker: { voice: 'male' }, context })); });
  await voices;
  log('DONE');
}
