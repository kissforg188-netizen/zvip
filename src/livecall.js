import { randomUUID } from 'node:crypto';

const PAUSE_MS = 1500; // this long without new words ends a line on the screen

// Google puts a space after every Thai word; Thai is written without them.
const tidy = (text) => text.replace(/([\u0E00-\u0E7F]) (?=[\u0E00-\u0E7F])/g, '$1').trim();

// The live translation of one call: a line per speaker. Sound comes in while they talk and goes out to the other phone.
export function openLiveCall({ provider, config, billing, db, call, people, broadcast, pushSound, messageById, down }) {
  const lines = new Map();
  let closed = false, dead = false;
  const saving = new Set();
  const stop = () => {
    if (closed) return;
    closed = true;
    clearInterval(meter);
    for (const l of lines.values()) { l.line.close(); l.flush(); }
    settle();
  };
  const fail = () => { if (dead || closed) return; dead = true; stop(); down(); };

  for (const speaker of people) {
    const listener = people.find((p) => p.id !== speaker.id);
    const l = { heard: '', said: '', in: 0, out: 0, timer: null };
    l.flush = () => {
      clearTimeout(l.timer);
      const heard = tidy(l.heard), said = l.said.trim();
      l.heard = l.said = '';
      if (!heard && !said) return;
      broadcast(people, { type: 'caption', callId: call.id, speakerId: speaker.id, heard: '', said: '' });
      if (!said) return; // a noise, or words already in the listener's language
      const job = save(speaker, listener.lang, heard || said, said).catch((error) => console.error('live line not saved', error)).finally(() => saving.delete(job));
      saving.add(job);
    };
    const words = () => {
      broadcast(people, { type: 'caption', callId: call.id, speakerId: speaker.id, heard: tidy(l.heard), said: l.said.trim() });
      clearTimeout(l.timer);
      if (l.said.length > 160 && /[.!?。…]\s*$/.test(l.said)) return l.flush();
      l.timer = setTimeout(l.flush, l.said ? PAUSE_MS : PAUSE_MS * 4); // the translation comes some seconds after the words
    };
    l.line = provider.open({
      to: listener.lang,
      audio: (pcm) => { if (closed) return; if (!l.out && !l.told) { l.told = true; console.log(`live: first ${listener.lang} sound`); } l.out += pcm.length / 48_000; pushSound(listener.id, pcm); },
      heard: (text) => { if (!closed) { l.heard += text; words(); } },
      said: (text) => { if (!closed) { l.said += text; words(); } },
      down: fail,
    });
    lines.set(speaker.id, Object.assign(l, { from: speaker.lang, to: listener.lang }));
  }

  async function save(speaker, to, heard, said) {
    const id = randomUUID();
    await db.query(`INSERT INTO messages(id,room_id,sender_id,call_id,client_id,lang,text,status) VALUES($1,$2,$3,$4,$5,$6,$7,'done')`,
      [id, call.room_id, speaker.id, call.id, id, speaker.lang, heard.slice(0, 1000)]);
    await db.query('INSERT INTO message_translations(message_id,lang,text) VALUES($1,$2,$3)', [id, to, said.slice(0, 1000)]);
    broadcast(people, { type: 'message', message: await messageById(id), spoken: true });
  }
  // What Google charges is written down twice a minute, and the daily limit is checked with it.
  async function settle() {
    try {
      for (const l of lines.values()) {
        const used = l.in + l.out;
        if (!used) continue;
        const cost = Math.ceil(l.in / 60 * config.cost.liveInPerMinute + l.out / 60 * config.cost.liveOutPerMinute);
        l.in = l.out = 0;
        await billing.recordUsage({ userId: call.caller_id, callId: call.id, kind: 'live', provider: provider.name, model: provider.model, from: l.from, to: l.to, units: Math.round(used), unit: 'second', cost });
      }
      if (!closed) await billing.assertUnderCostCap();
    } catch (error) { console.error('live: stopped', error.code ?? error); fail(); }
  }
  const meter = setInterval(settle, 30_000);

  return {
    hear(userId, pcm) { const l = lines.get(userId); if (l && !closed) { l.in += pcm.length / 32_000; l.line.send(pcm); } },
    stop,
    idle: () => Promise.all(saving),
  };
}
