// Temporary: checks chat translation and the interpreter of calls once after a change, on the live server. Remove afterwards.
import { openInterpreter } from './providers/interpreter.js';
import { LINES } from './accuracy.js';
import { pitch, whoSpeaks } from './pitch.js';
import { speech, to16k } from './livecheck.js';

const wav = (pcm, rate = 16000) => { const h = Buffer.alloc(44); h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40); return Buffer.concat([h, pcm]); };
function phone(pcm, hot) {
  const out = Buffer.alloc(pcm.length), gain = hot ? 6 : 0.4; let low = 0, sum = 0;
  for (let i = 0; i < pcm.length; i += 2) sum += pcm.readInt16LE(i) ** 2;
  const noise = Math.sqrt(sum / (pcm.length / 2)) * gain * (hot ? 0.15 : 0.4);
  for (let i = 0; i < pcm.length; i += 2) { low = low * 0.7 + (Math.random() * 2 - 1) * 0.7; out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(pcm.readInt16LE(i) * gain + low * noise * 1.8))), i); }
  return out;
}

export async function bench(config, db, provider, billing) {
  const { google, maxplus } = config, setup = 'bench10';
  if (!google.key || (await db.query('SELECT 1 FROM checks WHERE setup=$1', [setup])).length) return;
  await db.query('INSERT INTO checks (setup) VALUES ($1) ON CONFLICT DO NOTHING', [setup]);
  const log = (...x) => console.log(`b10 | ${x.join(' | ').replace(/\n+/g, ' / ').slice(0, 700)}`);
  await billing.assertUnderCostCap().then(() => log('under the daily cap'), (e) => log('CAP', e.code));
  for (const [from, text] of LINES.filter((_, i) => i % 4 === 1)) {
    const to = from === 'th' ? 'ko' : 'th', at = Date.now();
    await provider.translate({ text, from, to, speaker: { voice: 'male' }, context: [] }).then((r) => log('chat', text, r.text, `${Date.now() - at} ms`), (e) => log('chat', text, `FAILED ${e.code ?? e.message}`));
  }
  const two = ['th', 'ko'].map((from) => [from, openInterpreter(google, { from, to: from === 'th' ? 'ko' : 'th', speaker: { voice: 'male' }, log })]);
  for (const [from, line] of two) for (const voice of ['male', 'female']) try {
    const text = LINES.find((l) => l[0] === from)[1], pcm = phone(await speech(maxplus, text, maxplus.voices[voice][0]), 1), began = Date.now(); let first = 0, words = 0;
    const heard = await line.hear(pcm), at = Date.now() - began;
    const said = await line.say(heard.text, { voice: whoSpeaks(pitch(pcm), 'male'), words() { words ||= Date.now() - began; }, sound() { first ||= Date.now() - began; } });
    log('call', voice, `heard ${at} ms ${heard.text}`, `words ${words}, voice ${first}, all ${Date.now() - began} ms`, said.text);
  } catch (e) { log('call', voice, `FAILED ${e.message}`); }
  for (const [, line] of two) line.close();
  log('DONE');
}
