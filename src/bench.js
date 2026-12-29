// Temporary: compares ways to translate calls on the live server, once. Remove after choosing.
import { speech } from './livecheck.js';
import { createLive } from './providers/live.js';
import { systemPrompt, userPrompt } from './providers/maxplus.js';

const LINES = {
  th: ['เมื่อวานพี่กลับบ้านดึกมากเลย ฝนตกหนัก รถติดตั้งสองชั่วโมง', 'กินข้าวหรือยัง วันนี้เป็นไงบ้าง เหนื่อยไหม', 'สิ้นเดือนหน้าเราจะบินไปหาที่ปูซาน วันที่ยี่สิบห้า มารับที่สนามบินได้ไหม',
    'อย่าเพิ่งโอนเงินนะ รอให้ของมาถึงก่อน แล้วค่อยโอนสามพันห้าร้อยบาท', 'ไม่ได้โกรธหรอก แค่งอนนิดหน่อย ก็เธอไม่ตอบไลน์ทั้งวันเลยอะ', 'ฮัลโหล ได้ยินไหม เสียงมันขาดๆ หายๆ ลองพูดใหม่อีกทีสิ'],
  ko: ['어제 회식하느라 늦게 들어왔어. 그래서 전화 못 했어, 미안해.', '밥 먹었어? 오늘 좀 피곤해 보이네. 무슨 일 있어?', '다음 달 이십오일에 연차 냈으니까 공항으로 데리러 갈게.',
    '아직 돈 보내지 마. 물건 확인하고 나서 보내면 돼, 십오만 원이야.', '화난 거 아니야. 그냥 좀 서운했어. 하루 종일 연락이 없길래.', '여보세요? 잘 안 들려. 소리가 자꾸 끊기는데 다시 말해 줄래?'],
};
const base = 'https://generativelanguage.googleapis.com/v1beta';
const NAMES = { th: 'Thai', ko: 'Korean' };
const wav = (pcm) => { const h = Buffer.alloc(44); h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(16000, 24); h.writeUInt32LE(32000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40); return Buffer.concat([h, pcm]); };
// A phone on a street: quieter, with noise about 12 dB under the voice.
function street(pcm) {
  const out = Buffer.alloc(pcm.length); let low = 0, sum = 0;
  for (let i = 0; i < pcm.length; i += 2) sum += pcm.readInt16LE(i) ** 2;
  const noise = Math.sqrt(sum / (pcm.length / 2)) * 0.25 * 0.4;
  for (let i = 0; i < pcm.length; i += 2) { low = low * 0.7 + (Math.random() * 2 - 1) * 0.7; out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(pcm.readInt16LE(i) * 0.4 + low * noise * 1.8))), i); }
  return out;
}

export async function bench(config, db) {
  const { google, maxplus } = config, setup = 'bench3';
  if (!google.key || (await db.query('SELECT 1 FROM checks WHERE setup=$1', [setup])).length) return;
  await db.query('INSERT INTO checks (setup) VALUES ($1) ON CONFLICT DO NOTHING', [setup]);
  const log = (...x) => console.log(`b3 | ${x.join(' | ').replace(/\n+/g, ' / ').slice(0, 900)}`);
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
  const claude = async (model, system, text) => {
    const res = await say(await fetch(`${maxplus.baseUrl}/v1/messages`, { method: 'POST', signal: AbortSignal.timeout(40_000), headers: { Authorization: `Bearer ${maxplus.key}`, 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: 2000, system, messages: [{ role: 'user', content: text }], output_config: { effort: 'low' }, ...(model.includes('sonnet-5-5') && { thinking: { type: 'between_tools' } }) }) }));
    return ((await res.json()).content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('').trim();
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
      if (n % 2) pcm = street(pcm); // every second one is noisy
      const data = wav(pcm).toString('base64'), sound = { inlineData: { mimeType: 'audio/wav', data } };
      const message = userPrompt({ text, context: [] });
      await Promise.all([
        ...['gemini-4-live-translate', 'gemini-3.5-live-translate-preview'].map((m) => run(`${id} live ${m.slice(7, 10)}`, () => through(createLive({ ...google, models: [m] }, { log: () => {} }), pcm, to))),
        ...['gemini-3.8-flash', 'gemini-4-argon', 'gemini-3.5-flash-lite'].map((m) => run(`${id} hear+tr ${m}`, () => ask(m, both, [sound]))),
        run(`${id} transcribe 3.5`, () => ask('gemini-3.5-transcribe', `Transcribe the ${NAMES[from]} speech.`, [sound])),
        ...['gemini-3.8-flash', 'gemini-4-argon'].map((m) => run(`${id} text ${m}`, () => ask(m, rules, [{ text: message }]))),
        ...['claude-sonnet-5-5', 'claude-opus-5-5'].map((m) => run(`${id} text ${m}`, () => claude(m, rules, message))),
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
