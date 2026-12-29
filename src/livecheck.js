import { createHash } from 'node:crypto';

// With a new Google key, translates one spoken Thai and one Korean sentence and logs how fast and how well.
// Costs about 0.5 baht and is not repeated once it has passed.
export async function liveCheck({ db, config, live, log = console.log }) {
  const { google, maxplus } = config;
  const setup = `live2:${createHash('sha256').update(JSON.stringify([google.key, google.models])).digest('hex')}`;
  if ((await db.query('SELECT 1 FROM checks WHERE setup=$1', [setup])).length) return true;
  let ok = true;
  for (const [to, voice, input] of [['ko', 'Orbit', 'สวัสดีครับ พรุ่งนี้ผมว่างตอนบ่ายสามโมง เราไปกินข้าวกันไหมครับ'], ['th', 'Capella', '안녕하세요, 내일 오후 세 시에 시간 괜찮으세요? 같이 밥 먹어요.']]) {
    try {
      const pcm = await speech(maxplus, input, voice);
      const r = await translate(live, pcm, to);
      log(`livecheck: to ${to} with ${live.model} | ${input} -> heard "${r.heard}" said "${r.said}" | speech ${r.length} ms, voice heard from ${r.first} to ${r.done} ms after it began, ${r.sound.toFixed(1)} s billed`);
      if (!r.said || r.first === null) ok = false;
    } catch (error) { ok = false; log(`livecheck: to ${to} FAILED ${error.message}`.slice(0, 300)); }
  }
  if (ok) await db.query('INSERT INTO checks (setup) VALUES ($1) ON CONFLICT DO NOTHING', [setup]);
  return ok;
}

export async function speech({ speechKey, baseUrl, ttsModel }, input, voice) {
  const headers = { Authorization: `Bearer ${speechKey}`, 'Content-Type': 'application/json' };
  const ask = async (path, init) => { const res = await fetch(baseUrl + path, { headers, signal: AbortSignal.timeout(40_000), ...init }); if (!res.ok) throw new Error(`speech ${res.status}`); return res; };
  const task = JSON.parse(await (await ask('/v1/speech/generations', { method: 'POST', body: JSON.stringify({ channel_slug: 'speak', model: ttsModel, input, voice, response_format: 'wav' }) })).text());
  return to16k(Buffer.from(await (await ask(`/v1/speech/generations/${encodeURIComponent(task.id)}/content`)).arrayBuffer()));
}
const loud = (pcm) => { let sum = 0; for (let i = 0; i + 1 < pcm.length; i += 2) sum += pcm.readInt16LE(i) ** 2; return Math.sqrt(sum / (pcm.length / 2)) > 130; };
// Any 16-bit mono WAV to bare 16 kHz samples.
export function to16k(wav) {
  if (wav.toString('latin1', 0, 4) !== 'RIFF') throw new Error('not a wav');
  const rate = wav.readUInt32LE(24), at = wav.indexOf('data', 12, 'latin1') + 8;
  const n = Math.floor((wav.length - at) / 2), out = Buffer.alloc(Math.floor(n * 16000 / rate) * 2);
  for (let i = 0; i < out.length / 2; i++) out.writeInt16LE(wav.readInt16LE(at + Math.min(n - 1, Math.floor(i * rate / 16000)) * 2), i * 2);
  return out;
}
// Sends the sound as fast as a person speaks it, then quiet, as a phone in a call does.
function translate(live, pcm, to) {
  return new Promise((resolve, reject) => {
    const began = Date.now(), r = { heard: '', said: '', first: null, sound: 0, done: 0, length: Math.round(pcm.length / 32) };
    const since = () => { r.done = Date.now() - began; };
    const line = live.open({ to,
      audio: (b) => { r.sound += b.length / 48_000; if (loud(b)) { r.first ??= Date.now() - began; since(); } },
      heard: (t) => { r.heard += t; }, said: (t) => { r.said += t; }, down: () => { clearInterval(timer); reject(new Error('no model could be reached')); } });
    let at = 0;
    const timer = setInterval(() => {
      line.send(at < pcm.length ? pcm.subarray(at, at + 3200) : Buffer.alloc(3200)); at += 3200;
      if (Date.now() - began > r.length + 12_000) { clearInterval(timer); line.close(); resolve(r); }
    }, 100);
  });
}
