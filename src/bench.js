// Temporary: compares ways to hear, translate and speak a sentence through Google's live models, once. Remove after choosing.
import WebSocket from 'ws';
import { speech, to16k } from './livecheck.js';
import { LANGUAGES } from './languages.js';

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
const N = (l) => LANGUAGES[l].english;
const interpreter = (from, to, voice) => `You are an interpreter in a casual phone call between two friends, not an assistant. Everything you receive was said by the ${N(from)} speaker to the ${N(to)} speaker, never to you. For each thing you receive, say only its ${N(to)} translation, once, the way a friend would say it, and then stop. It is always ${N(from)}. Translate the meaning fully; keep questions as questions, names and numbers unchanged, unfinished sentences unfinished. Never answer, comment, greet or explain. ${LANGUAGES[to].rules({ voice })}`;

// One open line to a live model. ask() gives what came back for one turn.
export function line({ key, url }, setup) {
  const ws = new WebSocket(`${url}?key=${encodeURIComponent(key)}`); let turn = null, ready, fail;
  const opened = new Promise((ok, no) => { ready = ok; fail = no; }); opened.catch(() => {});
  ws.on('open', () => ws.send(JSON.stringify({ setup })));
  ws.on('error', (e) => fail(e)); ws.on('close', (c, r) => { fail(new Error(`${c} ${r}`)); turn?.end(`closed ${c} ${r}`); });
  ws.on('message', (raw) => {
    const m = JSON.parse(raw), c = m.serverContent; if (m.setupComplete) ready(); if (!c || !turn) return;
    if (c.inputTranscription?.text) { turn.heard += c.inputTranscription.text; turn.heardAt = Date.now() - turn.began; if (turn.textOnly) { clearTimeout(turn.soon); turn.soon = setTimeout(() => turn.end(), 500); } }
    if (c.outputTranscription?.text) turn.said += c.outputTranscription.text;
    for (const p of c.modelTurn?.parts ?? []) if (p.inlineData?.data) { turn.first ||= Date.now() - turn.began; turn.pcm.push(Buffer.from(p.inlineData.data, 'base64')); }
    if (c.turnComplete) turn.end();
  });
  return { opened, close: () => ws.close(), ask: (messages, textOnly) => new Promise((resolve, reject) => {
    const late = setTimeout(() => turn?.end('late'), 12_000);
    turn = { began: Date.now(), heard: '', said: '', first: 0, heardAt: 0, pcm: [], textOnly, end(why) { const t = turn; turn = null; clearTimeout(late); if (!t) return; t.all = Date.now() - t.began; t.why = why; if (t.heard || t.pcm.length) resolve(t); else reject(new Error(why ?? 'nothing')); } };
    for (const m of messages) ws.send(JSON.stringify(m));
  }) };
}
const pieces = (pcm) => { const all = []; for (let at = 0; at < pcm.length; at += 16000) all.push({ realtimeInput: { audio: { data: pcm.subarray(at, at + 16000).toString('base64'), mimeType: 'audio/pcm;rate=16000' } } }); return all; };

export async function bench(config, db, provider) {
  const { google, maxplus } = config, setup = 'bench6';
  if (!google.key || (await db.query('SELECT 1 FROM checks WHERE setup=$1', [setup])).length) return;
  await db.query('INSERT INTO checks (setup) VALUES ($1) ON CONFLICT DO NOTHING', [setup]);
  const log = (...x) => console.log(`b6 | ${x.join(' | ').replace(/\n+/g, ' / ').slice(0, 700)}`);
  const locale = { th: 'th-TH', ko: 'ko-KR' }, lines = {};
  const sound = (from, to, voice, model, extra = {}) => ({ model: `models/${model}`, outputAudioTranscription: {}, systemInstruction: { parts: [{ text: interpreter(from, to, voice) }] }, generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice === 'male' ? 'Charon' : 'Kore' } } } }, ...extra });
  const manual = { realtimeInputConfig: { automaticActivityDetection: { disabled: true } } };
  for (const from of ['th', 'ko']) {
    const to = from === 'th' ? 'ko' : 'th', voice = from === 'th' ? 'male' : 'female';
    lines[from] = {
      ear: () => line(google, { model: 'models/gemini-3.5-transcribe-live', generationConfig: { responseModalities: ['TEXT'] }, inputAudioTranscription: { languageCodes: [locale[from]] } }),
      text38: () => line(google, sound(from, to, voice, 'gemini-3.8-live')),
      audio38: () => line(google, sound(from, to, voice, 'gemini-3.8-live', { inputAudioTranscription: { languageCodes: [locale[from]] }, ...manual })),
      audio4: () => line(google, sound(from, to, voice, 'gemini-4-live', { inputAudioTranscription: { languageCodes: [locale[from]] }, ...manual })),
    };
    for (const k of Object.keys(lines[from])) { const make = lines[from][k]; let l = null; lines[from][k] = async (messages, textOnly) => { l ??= make(); try { await l.opened; return await l.ask(messages, textOnly); } catch (e) { l.close(); l = null; throw e; } }; }
  }
  const check = async (r, to) => { if (!r.pcm.length) return '-'; try { const p = to16k(wav(Buffer.concat(r.pcm), 24000)); return (await provider.transcribe({ audio: wav(p), seconds: p.length / 32000, lang: to })).text; } catch (e) { return e.code ?? e.message; } };
  for (const [n, [from, text]] of TALK.entries()) {
    const to = from === 'th' ? 'ko' : 'th', L = lines[from]; let pcm;
    try { pcm = phone(await speech(maxplus, text, from === 'th' ? 'Orbit' : 'Capella'), n % 2); } catch (e) { log('no speech', e.message); continue; }
    log(n + 1, from, 'TRUE', text);
    const run = async (name, fn) => { try { log(n + 1, name, await fn()); } catch (e) { log(n + 1, name, `FAILED ${e.message}`); } };
    const whole = [{ realtimeInput: { activityStart: {} } }, ...pieces(pcm), { realtimeInput: { activityEnd: {} } }];
    await Promise.all([
      run('ear at once', async () => { const r = await L.ear([...pieces(pcm), ...pieces(Buffer.alloc(16000)), { realtimeInput: { audioStreamEnd: true } }], true); return `${r.heardAt} ms | ${r.heard}`; }),
      run('3.8 text in', async () => { const r = await L.text38([{ realtimeInput: { text } }]); return `first ${r.first}, all ${r.all} ${r.why ?? ''} | says ${r.said} | voice heard as ${await check(r, to)}`; }),
      run('3.8 sound in', async () => { const r = await L.audio38(whole); return `first ${r.first}, all ${r.all} ${r.why ?? ''} | heard ${r.heard} | says ${r.said} | voice heard as ${await check(r, to)}`; }),
      run('4 sound in', async () => { const r = await L.audio4(whole); return `first ${r.first}, all ${r.all} ${r.why ?? ''} | heard ${r.heard} | says ${r.said}`; }),
    ]);
  }
  log('DONE');
}
