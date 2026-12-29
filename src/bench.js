// Temporary: compares ways to translate calls on the live server, once. Remove after choosing.
import WebSocket from 'ws';
import { speech } from './livecheck.js';
import { createLive } from './providers/live.js';
import { systemPrompt, userPrompt } from './providers/maxplus.js';

const LINES = {
  th: ['ฮัลโหล ได้ยินไหม', 'ได้ยินเสียงแล้ว ชัดเลย', 'ตอนนี้โอเคเลย เดี๋ยวลองพูดยาวๆ ดูนะ', 'สิ้นเดือนหน้าเราจะบินไปหาที่ปูซาน วันที่ยี่สิบห้า มารับที่สนามบินได้ไหม', 'ไม่ได้โกรธหรอก แค่งอนนิดหน่อย ก็เธอไม่ตอบไลน์ทั้งวันเลยอะ', 'แป๊บนึงนะ เดี๋ยวโทรกลับ มีคนมาหา'],
  ko: ['여보세요? 들려요?', '응, 잘 들려. 뭐 하고 있어?', '지금 밥 먹는 중이야. 너는 저녁 먹었어?', '다음 달 이십오일에 연차 냈으니까 공항으로 데리러 갈게.', '화난 거 아니야. 그냥 좀 서운했어. 하루 종일 연락이 없길래.', '잠깐만, 누가 왔어. 조금 있다가 다시 걸게.'],
};
const base = 'https://generativelanguage.googleapis.com/v1beta';
const NAMES = { th: 'Thai', ko: 'Korean' };
const wav = (pcm) => { const h = Buffer.alloc(44); h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(16000, 24); h.writeUInt32LE(32000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40); return Buffer.concat([h, pcm]); };
// A phone on a street: quieter, with a narrow phone band and noise about 8 dB under the voice.
function street(pcm) {
  const out = Buffer.alloc(pcm.length); let low = 0, sum = 0;
  for (let i = 0; i < pcm.length; i += 2) sum += pcm.readInt16LE(i) ** 2;
  const noise = Math.sqrt(sum / (pcm.length / 2)) * 0.4 * 0.4;
  for (let i = 0; i < pcm.length; i += 2) { low = low * 0.7 + (Math.random() * 2 - 1) * 0.7; out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(pcm.readInt16LE(i) * 0.4 + low * noise * 1.8))), i); }
  return out;
}

// The live recogniser, told which language to expect.
function transcribe(google, pcm, locale) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${google.url}?key=${encodeURIComponent(google.key)}`), notes = [], length = Math.round(pcm.length / 32); let began, timer;
    const end = (fn, v) => { clearInterval(timer); clearTimeout(late); ws.close(); fn(v); };
    const late = setTimeout(() => end(resolve, notes.join(' ; ') || 'nothing'), length + 14_000);
    ws.on('open', () => ws.send(JSON.stringify({ setup: { model: 'models/gemini-3.5-transcribe-live', generationConfig: { responseModalities: ['TEXT'] }, inputAudioTranscription: { languageCodes: [locale] } } })));
    ws.on('error', (e) => end(reject, e));
    ws.on('close', (c, r) => { if (!began) end(reject, new Error(`${c} ${r}`)); });
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.setupComplete) {
        began = Date.now(); let at = 0;
        timer = setInterval(() => { if (ws.readyState !== 1) return; ws.send(JSON.stringify({ realtimeInput: { audio: { data: (at < pcm.length ? pcm.subarray(at, at + 3200) : Buffer.alloc(3200)).toString('base64'), mimeType: 'audio/pcm;rate=16000' } } })); at += 3200; }, 100);
      }
      const c = m.serverContent, t = Date.now() - began;
      if (c?.interimInputTranscription?.text && notes.length < 1) notes.push(`first words at ${t}: ${c.interimInputTranscription.text}`);
      if (c?.inputTranscription?.text) notes.push(`final ${t - length} after speech: ${c.inputTranscription.text}`);
    });
  });
}

export async function bench(config, db, provider) {
  const maxplusStt = (audio, seconds, lang) => provider.transcribe({ audio, seconds, lang });
  const { google, maxplus } = config, setup = 'bench4';
  if (!google.key || (await db.query('SELECT 1 FROM checks WHERE setup=$1', [setup])).length) return;
  await db.query('INSERT INTO checks (setup) VALUES ($1) ON CONFLICT DO NOTHING', [setup]);
  const log = (...x) => console.log(`b4 | ${x.join(' | ').replace(/\n+/g, ' / ').slice(0, 900)}`);
  const go = (path, body) => fetch(base + path, { ...(body && { method: 'POST', body: JSON.stringify(body) }), headers: { 'x-goog-api-key': google.key, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(40_000) });
  const say = async (res) => { if (!res.ok) throw new Error(`${res.status} ${(await res.text()).replace(/\s+/g, ' ').slice(0, 260)}`); return res; };
  const run = async (name, fn) => { const t = Date.now(); try { const v = await fn(); log(name, `${Date.now() - t} ms`, v); } catch (e) { log(name, `${Date.now() - t} ms`, `FAILED ${e.message}`); } };

  try { log('models', ((await (await say(await go('/models?pageSize=1000'))).json()).models ?? []).map((m) => m.name.slice(7)).filter((m) => /gemini-(3\.[568]|4)/.test(m)).join(' ')); } catch (e) { log('models', e.message); }

  const ask = async (model, system, parts, extra = {}) => {
    const body = (think) => ({ systemInstruction: { parts: [{ text: system }] }, contents: [{ role: 'user', parts }], generationConfig: { ...(think && { thinkingConfig: { thinkingLevel: think } }), ...extra } });
    let res = await go(`/models/${model}:generateContent`, body('minimal'));
    if (res.status === 400) res = await go(`/models/${model}:generateContent`, body('low'));
    if (res.status === 400) res = await go(`/models/${model}:generateContent`, body(null));
    const d = await (await say(res)).json();
    return (d.candidates?.[0]?.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? '').join('').trim();
  };
  const through = (live, pcm, to) => new Promise((resolve, reject) => {
    const r = { heard: '', said: '', first: 0, done: 0 }, began = Date.now(), length = pcm.length / 32;
    const loud = (b) => { let s = 0; for (let i = 0; i + 1 < b.length; i += 2) s += b.readInt16LE(i) ** 2; return Math.sqrt(s / (b.length / 2)) > 130; };
    const line = live.open({ to, audio: (b) => { if (loud(b)) { r.first ||= Date.now() - began; r.done = Date.now() - began; } }, heard: (t) => { r.heard += t; }, said: (t) => { r.said += t; }, down: () => { clearInterval(timer); reject(new Error('down')); } });
    let at = 0;
    const timer = setInterval(() => {
      line.send(at < pcm.length ? pcm.subarray(at, at + 3200) : Buffer.alloc(3200)); at += 3200;
      if (Date.now() - began > length + 9000) { clearInterval(timer); line.close(); resolve(`${r.heard} => ${r.said} | starts ${r.first}, ends ${r.done - Math.round(length)} after speech`); }
    }, 100);
  });

  for (const from of ['th', 'ko']) {
    const to = from === 'th' ? 'ko' : 'th', speaker = { voice: from === 'th' ? 'male' : 'female' };
    const rules = systemPrompt({ from, to, speaker });
    const both = `${rules}\nThe message is a recording from a phone call. Reply with exactly two lines: first what was said in ${NAMES[from]}, then the ${NAMES[to]} translation.`;
    for (const [n, text] of LINES[from].entries()) {
      const id = `${from}${n + 1}`;
      log(id, 'TRUE', text);
      let pcm;
      try { pcm = await speech(maxplus, text, from === 'th' ? 'Orbit' : 'Capella'); } catch (e) { log(id, 'no speech', e.message); continue; }
      pcm = street(pcm);
      const data = wav(pcm).toString('base64'), sound = { inlineData: { mimeType: 'audio/wav', data } };
      const message = userPrompt({ text, context: [] });
      const locale = from === 'th' ? 'th-TH' : 'ko-KR';
      await Promise.all([
        run(`${id} live 4`, () => through(createLive({ ...google, models: ['gemini-4-live-translate'] }, { log: () => {} }), pcm, to)),
        run(`${id} live 4 locked`, () => through(createLive({ ...google, models: ['gemini-4-live-translate'] }, { log: () => {}, setup: { inputAudioTranscription: { languageCodes: [locale] } } }), pcm, to)),
        run(`${id} transcribe-live`, () => transcribe(google, pcm, locale)),
        run(`${id} hear+tr 3.5-lite`, () => ask('gemini-3.5-flash-lite', both, [sound])),
        run(`${id} text 3.5-lite`, () => ask('gemini-3.5-flash-lite', rules, [{ text: message }])),
        run(`${id} text helium`, () => ask('gemini-4-helium', rules, [{ text: message }])),
        run(`${id} maxplus stt`, async () => (await maxplusStt(wav(pcm), pcm.length / 32000, from)).text),
      ]);
    }
    for (const model of ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts']) {
      const text = LINES[to][1], t = Date.now();
      try {
        const res = await say(await go('/interactions', { model, stream: true, input: [{ type: 'user_input', content: [{ type: 'text', text }] }], response_format: { type: 'audio' }, generation_config: { speech_config: [{ voice: 'Kore' }] } }));
        let first = 0, size = 0, head = '';
        for await (const part of res.body) { const s = Buffer.from(part).toString(); size += s.length; if (head.length < 200) head += s; if (!first && size > 3000) first = Date.now() - t; }
        log(`voice ${to} ${model}`, `first sound ${first} ms, all ${Date.now() - t} ms, ${size} bytes`, head.slice(0, 200));
      } catch (e) { log(`voice ${to} ${model}`, 'FAILED', e.message); }
    }
  }
  log('DONE');
}
