import test from 'node:test';
import assert from 'node:assert/strict';
import { start } from './helpers.js';
import { fakeLive } from './live-server.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const loud = Buffer.alloc(3840); for (let i = 0; i < 1920; i++) loud.writeInt16LE(i % 40 < 20 ? 6000 : -6000, i * 2);
const talk = (p) => { for (let i = 0; i < 6; i++) p.ws.send(loud); for (let i = 0; i < 4; i++) p.ws.send(Buffer.alloc(3840)); };
async function calling(options, env = {}) {
  const google = await fakeLive(options);
  const app = await start({ GEMINI_API_KEY: 'test', CALL_MODE: 'live', LIVE_URL: google.url, ...env });
  const { a, b, roomId } = await app.pair();
  const sound = { a: 0, b: 0 };
  a.ws.on('message', (m, binary) => { if (binary) sound.a += m.length; }); b.ws.on('message', (m, binary) => { if (binary) sound.b += m.length; });
  const { id } = (await a.req('POST', `/api/rooms/${roomId}/call`)).data;
  const answered = (await b.req('POST', `/api/calls/${id}/answer`)).data;
  return { google, app, a, b, roomId, id, sound, answered, close: async () => { await app.close(); await google.close(); } };
}

test('a live call translates while people talk, and only the other side hears it', async () => {
  const c = await calling({ refuse: ['gemini-4'] }); // the second model takes over
  assert.equal(c.answered.live, true);
  talk(c.a);
  const caption = await c.b.until((e) => e.type === 'caption' && e.said === '안녕하세요.');
  assert.equal(caption.said, '안녕하세요.');
  await wait(100);
  assert.ok(c.sound.b > 30_000); assert.equal(c.sound.a, 0);
  const { message, spoken } = await c.a.until((e) => e.type === 'message', 5000);
  assert.equal(spoken, true);
  assert.equal(message.text, 'สวัสดีครับ'); assert.equal(message.translations.ko, '안녕하세요.'); assert.equal(message.status, 'done');
  talk(c.b); await wait(200);
  await c.a.req('POST', `/api/calls/${c.id}/end`);
  const lines = (await c.a.req('GET', `/api/rooms/${c.roomId}/messages?call=${c.id}`)).data;
  assert.equal(lines.length, 2, 'the last words are kept when the call ends');
  await wait(100);
  assert.equal(c.google.connections.size, 0, 'nothing stays open after the call');
  const [{ n, cost }] = await c.app.db.query("SELECT COUNT(*) AS n, SUM(cost) AS cost FROM usage_events WHERE kind='live'");
  assert.equal(Number(n), 2); assert.ok(Number(cost) > 0);
  await c.close();
});

test('without Google the call goes on sentence by sentence', async () => {
  const c = await calling({ refuse: ['gemini'] });
  const { call } = await c.a.until((e) => e.type === 'call' && e.call.status === 'active' && !e.call.live, 5000);
  assert.equal(call.id, c.id);
  await c.close();
});

test('a lost Google connection is opened again', async () => {
  const c = await calling();
  await wait(100);
  for (const ws of c.google.connections) ws.close(1011, 'gone');
  await wait(100);
  talk(c.a);
  await c.b.until((e) => e.type === 'caption' && e.said === '안녕하세요.');
  await c.close();
});
