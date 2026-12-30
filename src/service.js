import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { AppError } from './billing.js';
import { LANGUAGES, detectLanguage } from './languages.js';
import { openLiveCall } from './livecall.js';
import { pitch, whoSpeaks } from './pitch.js';
import { openInterpreter } from './providers/interpreter.js';
import { firstGood } from './providers/google.js';

const hash = (s) => createHash('sha256').update(s).digest('hex');
const secret = () => randomBytes(32).toString('base64url');
const INVITE_DAYS = 7;
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32, without look-alikes
const AUDIO_TTL_MS = 5 * 60_000;

export function createService({ db, billing, provider, liveProvider, ear, config, push, pushSound, listensTo = () => 'voice', notify = async () => {}, outdated = async () => {} }) {
  const audio = new Map(); // id -> { roomId, data, mime }: kept in memory for five minutes, never on disk
  const live = new Map(); // callId -> { ring, meter, drops: per person, chains: per speaker, voices: per message and language }

  const one = async (sql, params) => (await db.query(sql, params))[0];
  const members = (roomId) => db.query(
    'SELECT u.id,u.name,u.lang,u.voice,u.voice_name AS "voiceName" FROM room_members m JOIN users u ON u.id=m.user_id WHERE m.room_id=$1 ORDER BY u.id', [roomId]);

  async function roomFor(userId, roomId) {
    const people = await members(roomId);
    if (!people.some((p) => p.id === userId)) throw new AppError('not_found', 404);
    return people;
  }
  const broadcast = (people, event) => { for (const p of people) push(p.id, event); };

  // ---- people and invites ----
  function cleanProfile({ name, lang, voice, voiceName }) {
    const clean = String(name ?? '').trim().slice(0, 40);
    if (!clean) throw new AppError('name_required');
    if (!config.enabledLangs.includes(lang)) throw new AppError('bad_language');
    if (voice !== 'male' && voice !== 'female') throw new AppError('bad_voice');
    if (voiceName && !config.maxplus.voices[voice].includes(voiceName)) throw new AppError('bad_voice');
    return { name: clean, lang, voice, voiceName: voiceName || null }; // no name: the app picks one that fits
  }
  async function signup(profile, { code, invite }) {
    const p = cleanProfile(profile);
    const invited = invite && await one('SELECT 1 FROM invites WHERE token_hash=$1 AND used_by IS NULL AND expires_at>now()', [hash(invite)]);
    if (!invited && config.signupCode && code !== config.signupCode) throw new AppError('bad_code', 403);
    const token = secret();
    const id = randomUUID();
    await db.query('INSERT INTO users(id,name,lang,voice,voice_name,token_hash) VALUES($1,$2,$3,$4,$5,$6)', [id, p.name, p.lang, p.voice, p.voiceName, hash(token)]);
    if (config.price.starterCredit) await billing.credit(id, config.price.starterCredit, 'starter', `starter:${id}`);
    return { id, token };
  }
  const userByToken = (token) => token ? one(
    'SELECT id,name,lang,voice,voice_name AS "voiceName" FROM users WHERE token_hash=$1 OR id=(SELECT user_id FROM sessions WHERE token_hash=$1)', [hash(token)]) : undefined;
  // A short code opens the same account in another browser. An iPhone home screen icon counts as one.
  async function createDeviceCode(userId) {
    const code = Array.from(randomBytes(10), (b) => CODE_LETTERS[b % 32]).join('');
    await db.query('DELETE FROM device_codes WHERE user_id=$1 OR expires_at<now()', [userId]);
    await db.query("INSERT INTO device_codes(code_hash,user_id,expires_at) VALUES($1,$2,now()+interval '10 minutes')", [hash(code), userId]);
    return code;
  }
  async function useDeviceCode(input) {
    const code = String(input ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const used = await one('DELETE FROM device_codes WHERE code_hash=$1 AND expires_at>now() RETURNING user_id', [hash(code)]);
    if (!used) throw new AppError('bad_device_code', 403);
    const token = secret();
    await db.query('INSERT INTO sessions(token_hash,user_id) VALUES($1,$2)', [hash(token), used.user_id]);
    return token;
  }
  async function updateProfile(userId, profile) {
    const p = cleanProfile(profile);
    await db.query('UPDATE users SET name=$2,lang=$3,voice=$4,voice_name=$5 WHERE id=$1', [userId, p.name, p.lang, p.voice, p.voiceName]);
    for (const peer of await db.query(
      'SELECT DISTINCT b.user_id FROM room_members a JOIN room_members b ON a.room_id=b.room_id WHERE a.user_id=$1', [userId])) push(peer.user_id, { type: 'rooms' });
  }
  async function createInvite(userId) {
    const token = secret();
    await db.query(`INSERT INTO invites(token_hash,created_by,expires_at) VALUES($1,$2,now()+make_interval(days=>${INVITE_DAYS}))`, [hash(token), userId]);
    return token;
  }
  const inviteInfo = (token) => one(
    'SELECT u.name,u.lang FROM invites i JOIN users u ON u.id=i.created_by WHERE i.token_hash=$1 AND i.used_by IS NULL AND i.expires_at>now()', [hash(token)]);
  async function acceptInvite(userId, token) {
    const { roomId, host } = await db.tx(async (t) => {
      const [inv] = await t.query('SELECT * FROM invites WHERE token_hash=$1 AND used_by IS NULL AND expires_at>now() FOR UPDATE', [hash(token)]);
      if (!inv) throw new AppError('invite_invalid', 404);
      if (inv.created_by === userId) throw new AppError('invite_own');
      const [known] = await t.query(
        'SELECT a.room_id FROM room_members a JOIN room_members b ON a.room_id=b.room_id WHERE a.user_id=$1 AND b.user_id=$2', [userId, inv.created_by]);
      const id = known?.room_id ?? randomUUID();
      if (!known) {
        await t.query('INSERT INTO rooms(id) VALUES($1)', [id]);
        await t.query('INSERT INTO room_members(room_id,user_id) VALUES($1,$2),($1,$3)', [id, userId, inv.created_by]);
      }
      await t.query('UPDATE invites SET used_by=$2 WHERE token_hash=$1', [inv.token_hash, userId]);
      return { roomId: id, host: inv.created_by };
    });
    push(host, { type: 'rooms' });
    return roomId;
  }

  // ---- messages ----
  async function withTranslations(rows) {
    if (!rows.length) return [];
    const tr = await db.query('SELECT message_id,lang,text FROM message_translations WHERE message_id = ANY($1)', [rows.map((r) => r.id)]);
    return rows.map((r) => ({
      id: r.id, seq: Number(r.seq), roomId: r.room_id, senderId: r.sender_id, callId: r.call_id, clientId: r.client_id,
      lang: r.lang, text: r.text, status: r.status, at: r.created_at,
      translations: Object.fromEntries(tr.filter((x) => x.message_id === r.id).map((x) => [x.lang, x.text])),
    }));
  }
  const messageById = async (id) => (await withTranslations(await db.query('SELECT * FROM messages WHERE id=$1', [id])))[0];

  async function listRooms(userId) {
    const rows = await db.query(
      `SELECT m.room_id, u.id, u.name, u.lang, u.voice, u.voice_name FROM room_members m JOIN room_members o ON o.room_id=m.room_id AND o.user_id<>m.user_id
       JOIN users u ON u.id=o.user_id WHERE m.user_id=$1`, [userId]);
    const last = await withTranslations(await db.query(
      'SELECT DISTINCT ON (room_id) * FROM messages WHERE room_id = ANY($1) ORDER BY room_id, seq DESC', [rows.map((r) => r.room_id)]));
    return rows.map((r) => ({ id: r.room_id, peer: { id: r.id, name: r.name, lang: r.lang, voice: r.voice, voiceName: r.voice_name }, last: last.find((m) => m.roomId === r.room_id) ?? null }))
      .sort((a, b) => (b.last?.seq ?? 0) - (a.last?.seq ?? 0));
  }
  async function listMessages(userId, roomId, { before, callId }) {
    await roomFor(userId, roomId);
    const rows = await db.query(
      `SELECT * FROM messages WHERE room_id=$1 AND ($2::bigint IS NULL OR seq<$2) AND ($3::text IS NULL OR call_id=$3) ORDER BY seq DESC LIMIT 50`,
      [roomId, before ?? null, callId ?? null]);
    return withTranslations(rows.reverse());
  }

  // Translate a stored message into every language the room reads, except the one it is in.
  async function translateMessage(message, people, payerId) {
    const sender = people.find((p) => p.id === message.senderId);
    const targets = [...new Set(people.map((p) => p.lang))].filter((l) => l !== message.lang);
    const earlier = await db.query('SELECT text FROM messages WHERE room_id=$1 AND seq<$2 ORDER BY seq DESC LIMIT 4', [message.roomId, message.seq]);
    const context = earlier.reverse().map((r) => r.text.slice(0, 300));
    await billing.assertUnderCostCap();
    await Promise.all(targets.map(async (to) => {
      const r = await provider.translate({ text: message.text, from: message.lang, to, speaker: sender, context });
      await billing.recordUsage({ ...r, userId: payerId, callId: message.callId, kind: 'translate', provider: provider.name, from: message.lang, to });
      await db.query('INSERT INTO message_translations(message_id,lang,text) VALUES($1,$2,$3) ON CONFLICT (message_id,lang) DO UPDATE SET text=EXCLUDED.text', [message.id, to, r.text]);
    }));
    await db.query("UPDATE messages SET status='done' WHERE id=$1", [message.id]);
    const done = await messageById(message.id);
    if (done) broadcast(people, { type: 'message', message: done });
    return done;
  }

  async function runText(message, people, attempt) {
    let ref = null;
    try {
      ref = await billing.chargeText(message.senderId, message.id, attempt);
      return await translateMessage(message, people, message.senderId);
    } catch (error) {
      if (ref) await billing.refund(message.senderId, config.price.text, ref);
      await db.query("UPDATE messages SET status='failed' WHERE id=$1", [message.id]);
      broadcast(people, { type: 'message', message: { ...message, status: 'failed' } });
      push(message.senderId, { type: 'error', code: error instanceof AppError ? error.code : 'server_error' });
      if (!(error instanceof AppError)) console.error('text failed', error);
    }
  }

  async function sendText(userId, roomId, { text, clientId }) {
    const people = await roomFor(userId, roomId);
    const clean = String(text ?? '').trim();
    if (!clean || clean.length > 1000) throw new AppError('bad_text');
    if (!/^[\w-]{8,64}$/.test(clientId ?? '')) throw new AppError('bad_client_id');
    const me = people.find((p) => p.id === userId);
    const lang = detectLanguage(clean, me.lang, people.map((p) => p.lang));
    const id = randomUUID();
    const [row] = await db.query(
      `INSERT INTO messages(id,room_id,sender_id,client_id,lang,text,status) VALUES($1,$2,$3,$4,$5,$6,'pending')
       ON CONFLICT (sender_id,client_id) DO NOTHING RETURNING *`, [id, roomId, userId, clientId, lang, clean]);
    if (!row) { // the phone sent it again after a lost connection
      return (await withTranslations(await db.query('SELECT * FROM messages WHERE sender_id=$1 AND client_id=$2', [userId, clientId])))[0];
    }
    const [message] = await withTranslations([row]);
    broadcast(people, { type: 'message', message });
    track(runText(message, people, 1));
    return message;
  }
  async function retryText(userId, messageId) {
    const row = await one(
      "UPDATE messages SET status='pending', attempt=attempt+1 WHERE id=$1 AND sender_id=$2 AND status='failed' AND call_id IS NULL RETURNING *", [messageId, userId]);
    if (!row) throw new AppError('not_found', 404);
    const people = await members(row.room_id);
    const [message] = await withTranslations([row]);
    broadcast(people, { type: 'message', message });
    track(runText(message, people, row.attempt));
    return message;
  }

  // ---- calls ----
  const callView = (c) => ({ id: c.id, roomId: c.room_id, callerId: c.caller_id, status: c.status, answeredAt: c.answered_at, endedAt: c.ended_at, reason: c.end_reason, minutes: c.minutes_billed, live: !!live.get(c.id)?.translation });
  const currentCall = (userId) => one(
    "SELECT c.* FROM calls c JOIN room_members m ON m.room_id=c.room_id WHERE m.user_id=$1 AND c.status<>'ended' LIMIT 1", [userId]);
  const pushCall = async (c) => broadcast(await members(c.room_id), { type: 'call', call: callView(c) });

  async function startCall(userId, roomId) {
    const people = await roomFor(userId, roomId);
    if (await billing.balance(userId) < config.price.callMinute) throw new AppError('no_credit', 402);
    await billing.assertUnderCostCap();
    const c = await db.tx(async (t) => {
      const ids = people.map((p) => p.id);
      await t.query('SELECT id FROM users WHERE id = ANY($1) ORDER BY id FOR UPDATE', [ids]);
      const busy = await t.query("SELECT 1 FROM calls c JOIN room_members m ON m.room_id=c.room_id WHERE m.user_id = ANY($1) AND c.status<>'ended'", [ids]);
      if (busy.length) throw new AppError('line_busy', 409);
      return (await t.query("INSERT INTO calls(id,room_id,caller_id,status) VALUES($1,$2,$3,'ringing') RETURNING *", [randomUUID(), roomId, userId]))[0];
    });
    live.set(c.id, { chains: new Map(), heard: new Set(), voices: new Map(), drops: new Map(), ring: setTimeout(() => track(endCall(c.id, 'missed')), config.ringSeconds * 1000) });
    await pushCall(c);
    // A closed app is reached by a notification, repeated while it rings: one alone is a single short buzz.
    const me = people.find((p) => p.id === userId);
    const call = () => { for (const p of people) if (p.id !== userId) track(notify(p.id, 'call', { name: me.name, callId: c.id })); };
    call();
    const state = live.get(c.id);
    if (state) state.again = setInterval(call, config.ringAgainSeconds * 1000);
    return callView(c);
  }

  async function answerCall(userId, callId) {
    const c = await one('SELECT * FROM calls WHERE id=$1', [callId]);
    if (!c) throw new AppError('not_found', 404);
    await roomFor(userId, c.room_id);
    if (c.caller_id === userId) throw new AppError('not_allowed', 403);
    const active = await one("UPDATE calls SET status='active',answered_at=now() WHERE id=$1 AND status='ringing' RETURNING *", [callId]);
    if (!active) throw new AppError('call_over', 409);
    const state = live.get(callId);
    clearTimeout(state?.ring); clearInterval(state?.again);
    if (!await billMinute(active, 1)) return callView(await one('SELECT * FROM calls WHERE id=$1', [callId]));
    let minute = 1;
    if (state && live.has(callId)) await openTranslation(active, state);
    if (state) state.meter = setInterval(() => track(billMinute(active, ++minute)), config.minuteMs);
    await pushCall({ ...active, minutes_billed: 1 });
    const people = await members(active.room_id);
    for (const p of people) track(outdated(p.id, active, people.find((x) => x !== p)?.id, p.lang));
    return callView({ ...active, minutes_billed: 1 });
  }

  // Live translation when there is a key for it. If it fails, both phones are told and go sentence by sentence.
  async function openTranslation(call, state) {
    const people = await members(call.room_id);
    if (!liveProvider || people.length !== 2 || people[0].lang === people[1].lang) return;
    if (config.google.calls === 'interpreter') {
      state.interpreters = new Map(people.map((p) => [p.id, openInterpreter(config.google, { from: p.lang, to: people.find((x) => x !== p).lang, speaker: p, names: people.map((x) => x.name)})]));
      return;
    }
    if (config.google.calls !== 'live') return;
    try { await billing.assertUnderCostCap(); } catch { return; }
    state.translation = openLiveCall({
      provider: liveProvider, config, billing, db, call, people, broadcast, pushSound, messageById,
      down: () => {
        console.log('call: live translation is off, going sentence by sentence');
        for (const p of people) speaking.delete(p.id);
        state.translation = null;
        track(one('SELECT * FROM calls WHERE id=$1', [call.id]).then((c) => c?.status === 'active' && pushCall(c)));
      },
    });
    for (const p of people) speaking.set(p.id, state.translation);
  }
  // Sound from a phone that is in a live call. Anything else is dropped.
  const speaking = new Map(); // userId -> the call's translation
  const hearSound = (userId, pcm) => speaking.get(userId)?.hear(userId, pcm);

  // Each started minute is charged to the caller, once, at its start.
  async function billMinute(c, minute) {
    try {
      await billing.charge(c.caller_id, config.price.callMinute, 'call', `call:${c.id}:${minute}`);
    } catch (error) {
      if (!(error instanceof AppError)) console.error('billing failed', error);
      await endCall(c.id, error.code === 'no_credit' ? 'no_credit' : 'server_error');
      return false;
    }
    await db.query('UPDATE calls SET minutes_billed=$2 WHERE id=$1', [c.id, minute]);
    const left = await billing.balance(c.caller_id);
    push(c.caller_id, { type: 'balance', balance: left, lastMinute: left < config.price.callMinute });
    return true;
  }

  async function endCall(callId, reason) {
    const c = await one("UPDATE calls SET status='ended',ended_at=now(),end_reason=$2 WHERE id=$1 AND status<>'ended' RETURNING *", [callId, reason]);
    const state = live.get(callId);
    if (state) {
      clearTimeout(state.ring); clearInterval(state.again); clearInterval(state.meter); for (const d of state.drops.values()) clearTimeout(d);
      if (state.translation) {
        const { translation } = state;
        for (const [id, t] of speaking) if (t === translation) speaking.delete(id);
        translation.stop();
        await translation.idle(); // the last words belong to the call
      }
      for (const i of state.interpreters?.values() ?? []) i.close();
      live.delete(callId);
    }
    if (c) await pushCall(c);
    if (c && !c.answered_at && reason !== 'declined') { // in place of the ringing notification
      const people = await members(c.room_id), caller = people.find((p) => p.id === c.caller_id);
      for (const p of people) if (p !== caller) track(notify(p.id, 'missed', { name: caller.name, callId }));
    }
  }
  async function hangUp(userId, callId) {
    const c = await one('SELECT * FROM calls WHERE id=$1', [callId]);
    if (!c) throw new AppError('not_found', 404);
    await roomFor(userId, c.room_id);
    if (c.status === 'active') console.log(`call: hung up after ${Math.round((Date.now() - new Date(c.answered_at)) / 1000)} s`);
    await endCall(callId, c.status === 'ringing' ? (c.caller_id === userId ? 'cancelled' : 'declined') : 'hangup');
  }

  // Passes a small message from one phone of a call to the other: who is talking, and how to connect video.
  async function signal(userId, callId, data) {
    const c = live.has(callId) && await one("SELECT room_id FROM calls WHERE id=$1 AND status='active'", [callId]);
    if (!c) throw new AppError('call_over', 409);
    const people = await roomFor(userId, c.room_id);
    if (typeof data?.sound === 'string') return console.log(`call: ${people.find((p) => p.id === userId).lang} phone: ${data.sound.slice(0, 120)}`); // helps find out why someone hears nothing
    broadcast(people.filter((p) => p.id !== userId), { type: 'signal', callId, data });
  }

  // One spoken sentence: speech to text, then translate. The listener's phone says it, or asks for a voice.
  async function utterance(userId, callId, wav, clientId) {
    const c = await one("SELECT * FROM calls WHERE id=$1 AND status='active'", [callId]);
    const state = live.get(callId);
    if (!c || !state) throw new AppError('call_over', 409);
    const people = await roomFor(userId, c.room_id);
    const seconds = wavSeconds(wav);
    if (!/^[\w-]{8,64}$/.test(clientId ?? '')) throw new AppError('bad_client_id');
    if (state.heard.has(clientId)) return; // sent twice over a bad connection
    state.heard.add(clientId);
    // Hearing starts at once, even while the sentence before is still being translated. What follows keeps the order.
    let letGo; // a sentence that needs the slower way does not hold up the ones after it
    const passed = new Promise((r) => { letGo = r; });
    const job = speakJob(c, people, userId, wav, seconds, clientId, state.chains.get(userId), letGo);
    state.chains.set(userId, Promise.race([job.catch(() => {}), passed]));
    track(job);
  }
  async function speakJob(c, people, userId, wav, seconds, clientId, previous, letGo) {
    const speaker = people.find((p) => p.id === userId);
    const usage = { userId: c.caller_id, callId: c.id, provider: provider.name };
    const stage = (s) => broadcast(people, { type: 'stage', callId: c.id, speakerId: userId, stage: s });
    let shown = false;
    try {
      stage('translating');
      await billing.assertUnderCostCap();
      const interpreter = live.get(c.id)?.interpreters?.get(userId);
      if (interpreter && people.length === 2 && await interpret(interpreter, { c, people, speaker, wav, seconds, clientId, previous, usage })) return;
      if (interpreter) { await previous; letGo(); }
      const began = Date.now();
      const slow = async () => {
        const heard = await provider.transcribe({ audio: wav, seconds, lang: speaker.lang });
        await billing.recordUsage({ ...heard, ...usage, kind: 'stt', from: speaker.lang });
        return heard;
      };
      const others = [...new Set(people.map((p) => p.lang))].filter((l) => l !== speaker.lang);
      // Google hears and translates in one go. MaxPlus takes over when Google fails or lets us wait.
      const heard = ear && others.length === 1 ? await firstGood([async () => {
        const r = await ear.turn({ audio: wav, seconds, from: speaker.lang, to: others[0], speaker, context: await earlierLines(c) });
        await billing.recordUsage({ ...r, ...usage, provider: ear.name, kind: 'turn', from: speaker.lang, to: others[0] });
        return r;
      }, slow], 8000) : await slow();
      const hearing = Date.now() - began;
      await previous;
      if (!heard.text) return console.log(`call: ${seconds.toFixed(1)} s of sound without words, ${hearing} ms`);
      const [row] = await db.query(
        `INSERT INTO messages(id,room_id,sender_id,call_id,client_id,lang,text,status) VALUES($1,$2,$3,$4,$5,$6,$7,'pending')
         ON CONFLICT (sender_id,client_id) DO NOTHING RETURNING *`, [randomUUID(), c.room_id, userId, c.id, clientId, speaker.lang, heard.text.slice(0, 1000)]);
      if (!row) return;
      const [message] = await withTranslations([row]);
      shown = message;
      if (heard.translation) {
        await db.query('INSERT INTO message_translations(message_id,lang,text) VALUES($1,$2,$3)', [message.id, others[0], heard.translation.slice(0, 1000)]);
        await db.query("UPDATE messages SET status='done' WHERE id=$1", [message.id]);
        const done = await messageById(message.id);
        if (done) broadcast(people, { type: 'message', message: done });
        return console.log(`call: ${seconds.toFixed(1)} s of ${speaker.lang} speech, heard and translated in ${hearing} ms by ${heard.model}`);
      }
      const turn = Date.now();
      await translateMessage(message, people, c.caller_id);
      console.log(`call: ${seconds.toFixed(1)} s of speech, heard in ${hearing} ms, translated in ${Date.now() - turn} ms`);
    } catch (error) {
      if (!(error instanceof AppError)) console.error('utterance failed', error);
      if (shown) {
        await db.query("UPDATE messages SET status='failed' WHERE id=$1 AND status='pending'", [shown.id]);
        const m = await messageById(shown.id);
        if (m) broadcast(people, { type: 'message', message: m });
      }
      push(userId, { type: 'error', code: error instanceof AppError ? error.code : 'server_error' });
    } finally {
      await previous; // a failed sentence must not let the next one overtake
      stage('idle');
    }
  }
  // One sentence through the open lines. False when they fail before anything was heard, so that the slower way is taken.
  async function interpret(line, { c, people, speaker, wav, seconds, clientId, previous, usage }) {
    const listener = people.find((p) => p.id !== speaker.id), began = Date.now();
    let first = 0, shown = false;
    const caption = (heard, said) => { shown = true; broadcast(people, { type: 'caption', callId: c.id, speakerId: speaker.id, heard, said }); };
    try {
      const { text } = await line.hear(wav.subarray(44));
      const hearing = Date.now() - began;
      push(speaker.id, { type: 'caption', callId: c.id, speakerId: speaker.id, heard: text, said: '' }); shown = true;
      const hz = pitch(wav.subarray(44)), voice = line.last = whoSpeaks(hz, speaker.voice, line.last);
      await previous;
      const reads = listensTo(listener.id) === 'text'; // asked late: it can be switched in the middle of a call
      const r = await line.say(text, { voice: reads ? speaker.voice : voice,
        sound: (pcm) => { if (reads) return; first ||= Date.now() - began; pushSound(listener.id, pcm); },
        words: (said) => { if (reads) first ||= Date.now() - began; caption(text, said); },
      });
      caption('', '');
      await billing.recordUsage({ ...usage, provider: ear.name, kind: 'turn', model: r.model, from: speaker.lang, to: listener.lang, units: Math.ceil(seconds + r.seconds), unit: 'second', cost: Math.ceil(config.cost.turn + r.seconds * config.cost.voicePerSecond) });
      const [row] = await db.query(
        `INSERT INTO messages(id,room_id,sender_id,call_id,client_id,lang,text,status) VALUES($1,$2,$3,$4,$5,$6,$7,'done')
         ON CONFLICT (sender_id,client_id) DO NOTHING RETURNING id`, [randomUUID(), c.room_id, speaker.id, c.id, clientId, speaker.lang, text.slice(0, 1000)]);
      if (row) {
        await db.query('INSERT INTO message_translations(message_id,lang,text) VALUES($1,$2,$3)', [row.id, listener.lang, r.text.slice(0, 1000)]);
        broadcast(people, { type: 'message', message: await messageById(row.id), spoken: true });
      }
      console.log(`call: ${seconds.toFixed(1)} s of ${speaker.lang} speech, heard in ${hearing} ms, ${listener.lang} ${reads ? 'text' : `${voice} voice`} from ${first} ms, all in ${Date.now() - began} ms, ${hz} Hz`);
      return true;
    } catch (error) {
      if (shown) caption('', '');
      console.log(`call: interpreter failed after ${Date.now() - began} ms (${error.message}), taking the slower way`);
      return false;
    }
  }
  // The last lines of this call: they explain unclear words and who is meant.
  async function earlierLines(c) {
    const rows = await db.query('SELECT sender_id,lang,text FROM messages WHERE call_id=$1 ORDER BY seq DESC LIMIT 8', [c.id]);
    return rows.reverse().map((r) => `${LANGUAGES[r.lang].english} speaker: ${r.text.slice(0, 200)}`);
  }
  // A voice made here in the speaker's gender, for phones that cannot say the language or prefer it.
  async function voiceMessage(userId, callId, messageId) {
    const state = live.get(callId);
    const m = await messageById(messageId);
    if (!state || !m || m.callId !== callId || m.senderId === userId) throw new AppError('not_found', 404);
    const people = await roomFor(userId, m.roomId);
    const { lang } = people.find((p) => p.id === userId);
    const text = m.translations[lang];
    if (!text) throw new AppError('not_found', 404);
    const key = `${messageId}:${lang}`;
    if (ear && await streamVoice(state, callId, userId, text, people.find((p) => p.id === m.senderId), m.lang, lang)) return { streamed: true };
    if (!state.voices.has(key)) {
      const made = (async () => {
        await billing.assertUnderCostCap();
        const c = await one('SELECT caller_id FROM calls WHERE id=$1', [callId]);
        const { voice, voiceName } = people.find((p) => p.id === m.senderId);
        const began = Date.now();
        const voiced = await provider.speak({ text, voice, voiceName, lang });
        console.log(`call: ${lang} voice made in ${Date.now() - began} ms`);
        await billing.recordUsage({ ...voiced, userId: c.caller_id, callId, provider: provider.name, kind: 'tts', from: m.lang, to: lang });
        const id = randomUUID();
        audio.set(id, { roomId: m.roomId, data: voiced.audio, mime: voiced.mime });
        setTimeout(() => audio.delete(id), AUDIO_TTL_MS).unref();
        return `/api/audio/${id}`;
      })();
      made.catch(() => state.voices.delete(key));
      state.voices.set(key, made); // asking twice makes and pays for it once
    }
    return { url: await state.voices.get(key) };
  }
  // Google's voice goes to the phone while it is still being made. Lines are made side by side but sent one after the other.
  // False when nothing could be sent, so that another voice is tried.
  async function streamVoice(state, callId, userId, text, speaker, from, to) {
    await billing.assertUnderCostCap();
    const c = await one('SELECT caller_id FROM calls WHERE id=$1', [callId]);
    const before = state.sending?.get(userId) ?? Promise.resolve();
    const began = Date.now(), waiting = [];
    let turn = false, sent = false;
    const out = (pcm) => {
      if (!sent) { sent = true; console.log(`call: ${to} voice starts after ${Date.now() - began} ms`); push(userId, { type: 'saying', callId, text }); }
      pushSound(userId, pcm);
    };
    const making = ear.voice({ text, voice: speaker.voice, voiceName: speaker.voiceName }, (pcm) => { if (turn) out(pcm); else waiting.push(pcm); });
    const job = (async () => {
      making.catch(() => {});
      await before;
      turn = true;
      for (const pcm of waiting.splice(0)) out(pcm);
      const made = await making;
      await billing.recordUsage({ ...made, userId: c.caller_id, callId, provider: ear.name, kind: 'tts', from, to });
    })();
    state.sending ??= new Map();
    state.sending.set(userId, job.catch(() => {}));
    try { await job; return true; } catch { return sent; }
  }
  // A short sample of a ready-made voice in the listener's own language: made and paid for once, then kept.
  const samples = new Map();
  async function voiceSample(user, name) {
    const voice = Object.keys(config.maxplus.voices).find((g) => config.maxplus.voices[g].includes(name));
    if (!voice) throw new AppError('not_found', 404);
    const key = `${name}:${user.lang}`;
    if (!samples.has(key)) {
      const made = (async () => {
        const saved = await one('SELECT mime,data FROM voice_samples WHERE voice=$1 AND lang=$2', [`${provider.name}:${name}`, user.lang]);
        if (saved) return { mime: saved.mime, data: Buffer.from(saved.data, 'base64') };
        await billing.assertUnderCostCap();
        const voiced = await provider.speak({ text: LANGUAGES[user.lang].sample, voice, voiceName: name, lang: user.lang });
        await billing.recordUsage({ ...voiced, userId: user.id, provider: provider.name, kind: 'tts', from: user.lang, to: user.lang });
        await db.query('INSERT INTO voice_samples(voice,lang,mime,data) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
          [`${provider.name}:${name}`, user.lang, voiced.mime, voiced.audio.toString('base64')]);
        return { mime: voiced.mime, data: voiced.audio };
      })();
      made.catch(() => samples.delete(key));
      samples.set(key, made);
    }
    return samples.get(key);
  }
  async function getAudio(userId, id) {
    const a = audio.get(id);
    if (!a) throw new AppError('not_found', 404);
    await roomFor(userId, a.roomId);
    return a;
  }
  async function deleteCallMessages(userId, callId) {
    const c = await one('SELECT * FROM calls WHERE id=$1', [callId]);
    if (!c) throw new AppError('not_found', 404);
    const people = await roomFor(userId, c.room_id);
    await db.query('DELETE FROM messages WHERE call_id=$1', [callId]);
    broadcast(people, { type: 'call_deleted', callId, roomId: c.room_id });
  }

  // ---- connection state ----
  async function onOffline(userId) {
    const c = await currentCall(userId);
    const state = c && live.get(c.id);
    if (!state || state.drops.has(userId)) return;
    if (c.status === 'ringing' && c.caller_id !== userId) return; // still ringing: the app may be closed and opened by the notification
    state.drops.set(userId, setTimeout(() => track(endCall(c.id, 'dropped')), config.dropGraceSeconds * 1000));
  }
  async function onOnline(userId) {
    const c = await currentCall(userId);
    const state = c && live.get(c.id);
    if (state) { clearTimeout(state.drops.get(userId)); state.drops.delete(userId); }
    return c ? callView(c) : null;
  }

  const running = new Set();
  function track(p) {
    const q = p.catch((error) => console.error('background job failed', error)).finally(() => running.delete(q));
    running.add(q);
    return q;
  }

  return {
    signup, userByToken, createDeviceCode, useDeviceCode, updateProfile, createInvite, inviteInfo, acceptInvite,
    listRooms, listMessages, sendText, retryText,
    startCall, answerCall, hangUp, signal, utterance, hearSound, voiceMessage, voiceSample, getAudio, deleteCallMessages, onOffline, onOnline,
    idle: async () => { while (running.size) await Promise.all(running); },
    // Calls cannot survive a restart: their timers are gone. Minutes already used stay billed.
    recover: async () => {
      await db.query("UPDATE calls SET status='ended',ended_at=now(),end_reason='server_error' WHERE status<>'ended'");
      await db.query("UPDATE messages SET status='failed' WHERE status='pending'");
    },
    stop: () => { for (const s of live.values()) { clearTimeout(s.ring); clearInterval(s.again); clearInterval(s.meter); s.translation?.stop(); for (const i of s.interpreters?.values() ?? []) i.close(); for (const d of s.drops.values()) clearTimeout(d); } },
  };
}

// The app always records 16 kHz mono 16-bit WAV. Length is measured here, never taken from the phone.
export function wavSeconds(b) {
  const ok = b.length > 44 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 16) === 'WAVEfmt '
    && b.readUInt16LE(20) === 1 && b.readUInt16LE(22) === 1 && b.readUInt32LE(24) === 16000 && b.readUInt16LE(34) === 16;
  if (!ok) throw new AppError('bad_audio');
  const seconds = (b.length - 44) / 32000;
  if (seconds < 0.2 || seconds > 31) throw new AppError('bad_audio');
  return seconds;
}
