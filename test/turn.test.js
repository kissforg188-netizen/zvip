import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { start, wav } from './helpers.js';
import { firstGood, inOwnLetters } from '../src/providers/google.js';
import { SentenceDetector } from '../public/voice.js';

const wait = (ms, v) => new Promise((r) => setTimeout(r, ms, v));
async function google(answer) {
  const asked = [], voices = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    if (req.url.endsWith('/interactions')) {
      voices.push(JSON.parse(raw).generation_config.speech_config[0].voice);
      if (answer.mute) return res.writeHead(429).end('quota');
      res.writeHead(200);
      for (let i = 0; i < 3; i++) res.write(`event: step.delta\ndata: ${JSON.stringify({ event_type: 'step.delta', delta: { type: 'audio', data: Buffer.alloc(4801, 7).toString('base64') } })}\n\n`);
      return res.end('event: done\ndata: [DONE]\n\n');
    }
    const model = /models\/(.+):/.exec(req.url)[1], body = JSON.parse(raw);
    asked.push({ model, body });
    const a = await answer(model, body, asked.length);
    res.writeHead(a.status ?? 200).end(a.status ? 'no' : JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(a) }] } }] }));
  });
  await new Promise((r) => server.listen(0, r));
  return { asked, voices, url: `http://localhost:${server.address().port}`, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}
async function calling(answer) {
  const g = await google(answer);
  const app = await start({ GEMINI_API_KEY: 'test', GEMINI_API_URL: g.url, TURN_MODEL: 'one,two' });
  const { a, b, roomId } = await app.pair();
  const { id } = (await a.req('POST', `/api/rooms/${roomId}/call`)).data;
  const live = (await b.req('POST', `/api/calls/${id}/answer`)).data.live;
  return { g, app, a, b, id, live, say: (p) => p.req('POST', `/api/calls/${id}/speech?id=${crypto.randomUUID()}`, wav()), close: async () => { await app.close(); await g.close(); } };
}
const done = (e) => e.type === 'message' && e.message.status === 'done';

test('one request hears and translates, with the earlier lines and the languages fixed', async () => {
  const c = await calling((m, b, n) => (n === 1 ? { heard: 'กินข้าวหรือยัง', translation: '밥 먹었어요?' } : { heard: '응, 먹었어', translation: 'กินแล้ว' }));
  assert.equal(c.live, false);
  await c.say(c.a);
  const { message } = await c.b.until(done);
  assert.equal(message.text, 'กินข้าวหรือยัง'); assert.equal(message.translations.ko, '밥 먹었어요?');
  await c.say(c.b);
  await c.a.until((e) => done(e) && e.message.lang === 'ko');
  assert.match(JSON.stringify(c.g.asked[1].body.contents), /Thai speaker: กินข้าวหรือยัง/);
  assert.match(c.g.asked[1].body.systemInstruction.parts[0].text, /always Korean/);
  const [{ n }] = await c.app.db.query("SELECT COUNT(*) AS n FROM usage_events WHERE kind='turn' AND cost>0");
  assert.equal(Number(n), 2);
  await c.close();
});

test('the voice is sent to the listener as it is made; without it another voice is offered', async () => {
  const answer = () => ({ heard: 'กินข้าวหรือยัง', translation: '밥 먹었어요?' });
  const c = await calling(answer);
  let sound = 0; c.b.ws.on('message', (m, binary) => { if (binary) sound += m.length; });
  await c.say(c.a);
  const { message } = await c.b.until(done), ask = () => c.b.req('POST', `/api/calls/${c.id}/voice`, { messageId: message.id });
  assert.deepEqual((await ask()).data, { streamed: true });
  assert.equal((await c.b.until((e) => e.type === 'saying')).text, '밥 먹었어요?');
  await wait(50); assert.equal(sound, 14402); assert.deepEqual(c.g.voices, ['Charon']);
  answer.mute = true;
  assert.match((await ask()).data.url, /^\/api\/audio\//);
  await c.close();
});

test('Thai heard as Vietnamese is thrown away and the next model is asked', async () => {
  const c = await calling((m) => (m === 'one' ? { heard: 'mình chưa mấy', translation: '나는 아직' } : { heard: 'ยังไม่ค่อยเลย', translation: '아직 별로예요' }));
  await c.say(c.a);
  assert.equal((await c.b.until(done)).message.text, 'ยังไม่ค่อยเลย');
  await c.close();
});

test('Korean letters left in a Thai translation are not accepted', async () => {
  const c = await calling((m) => ({ heard: '잠깐만', translation: m === 'one' ? 'เ디แป๊บนะ' : 'แป๊บนะ' }));
  await c.say(c.b);
  assert.equal((await c.a.until(done)).message.translations.th, 'แป๊บนะ');
  await c.close();
});

test('when Google fails, MaxPlus takes over; noise says nothing', async () => {
  let quiet = false;
  const c = await calling(() => (quiet ? { heard: '', translation: '' } : { status: 503 }));
  await c.say(c.a);
  assert.equal((await c.b.until(done)).message.text, 'สวัสดีครับ วันนี้สะดวกคุยไหมครับ');
  quiet = true;
  await c.say(c.a); await wait(150);
  assert.equal(c.b.events.filter(done).length, 1);
  await c.close();
});

test('a slow answer is raced by the next one', async () => {
  assert.equal(await firstGood([() => wait(300, 'slow'), () => wait(10, 'quick')], 30), 'quick');
  assert.equal(await firstGood([() => Promise.reject(new Error('x')), () => wait(1, 'next')], 5000), 'next');
  await assert.rejects(firstGood([() => Promise.reject(new Error('x')), () => Promise.reject(new Error('y'))], 5000), /y/);
  assert.equal(inOwnLetters('with that.', 'th'), false); assert.equal(inOwnLetters('โอเค ok เลย', 'th'), true); assert.equal(inOwnLetters('555', 'th'), true);
});

test('sentences still end in a loud room', () => {
  const lengths = [], d = new SentenceDetector(16000, (w) => lengths.push((w.byteLength - 44) / 32000));
  const block = (level) => Float32Array.from({ length: 128 * 4 }, () => (Math.random() * 2 - 1) * level * 1.7);
  const feed = (level, seconds) => { for (let i = 0; i < seconds * 16000 / 512; i++) d.push(block(level)); };
  feed(0.04, 20); // a fan, all the time
  lengths.length = 0;
  for (let n = 0; n < 3; n++) { for (let i = 0; i < 6; i++) { feed(0.25, 0.3); feed(0.05, 0.1); } feed(0.04, 1.5); }
  assert.equal(lengths.length, 3); assert.ok(lengths.every((s) => s < 4), String(lengths));
});
