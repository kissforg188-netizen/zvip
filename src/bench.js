// Temporary: runs the lines of accuracy.js through the interpreter of calls once, with and without its guide, on the live server. Remove afterwards.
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

export async function bench(config, db, provider) {
  const { google, maxplus } = config, setup = 'bench9';
  if (!google.key || (await db.query('SELECT 1 FROM checks WHERE setup=$1', [setup])).length) return;
  await db.query('INSERT INTO checks (setup) VALUES ($1) ON CONFLICT DO NOTHING', [setup]);
  const log = (...x) => console.log(`b9 | ${x.join(' | ').replace(/\n+/g, ' / ').slice(0, 700)}`);
  await Promise.all(['ko', 'th'].map(async (from) => {
    const to = from === 'th' ? 'ko' : 'th', kinds = ['male', 'female'];
    const open = (plain) => openInterpreter(google, { from, to, speaker: { voice: 'male' }, names: [], plain, log });
    const plain = open(true), guided = open(false);
    for (const [n, [, text]] of LINES.filter((l) => l[0] === from).entries()) {
      try {
        const kind = kinds[n % 2], name = maxplus.voices[kind][n % maxplus.voices[kind].length], pcm = phone(await speech(maxplus, text, name), n % 3), hz = pitch(pcm);
        const run = async (line) => {
          const began = Date.now(); let first = 0;
          const heard = await line.hear(pcm).then((r) => r.text, (e) => `FAILED ${e.message}`), at = Date.now() - began;
          const again = Date.now(), said = await line.say(text, { words() {}, sound() { first ||= Date.now() - again; } }).then((r) => r.text, (e) => `FAILED ${e.message}`);
          return `${heard === text ? '=' : heard} (${at}) -> ${said} (${first})`;
        };
        const [a, b] = await Promise.all([run(plain), run(guided)]);
        const t0 = Date.now(), wrote = await guided.say(text, { voice: 'none' }).then((r) => `${r.text} (${Date.now() - t0}, ${r.seconds ? 'spoken' : 'written'})`, (e) => `FAILED ${e.message}`);
        log(`${from}${n + 1}`, `${name} ${kind} ${hz} Hz ${whoSpeaks(hz, 'male')}`, text, `PLAIN ${a}`, `GUIDE ${b}`, `TEXT ${wrote}`);
      } catch (e) { log(`${from}${n + 1}`, `FAILED ${e.message}`); }
    }
    plain.close(); guided.close(); log('DONE', from);
  }));
}
