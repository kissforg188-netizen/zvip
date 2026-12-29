import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import * as webpush from 'web-push';
import { start } from './helpers.js';

const phone = (host = 'fcm.googleapis.com') => {
  const ecdh = createECDH('prime256v1'); ecdh.generateKeys();
  return { endpoint: `https://${host}/send/${randomBytes(8).toString('hex')}`, keys: { p256dh: ecdh.getPublicKey('base64url'), auth: randomBytes(16).toString('base64url') } };
};

test('a call reaches a closed app by notification, again and again until it is over', async () => {
  const sent = []; let gone = false;
  const sendPush = async (sub, payload, options) => {
    if (gone) throw Object.assign(new Error('gone'), { statusCode: 410 });
    const { headers, body } = webpush.generateRequestDetails(sub, payload, options); // the real library accepts it
    assert.ok(body.length > 100); assert.equal(headers.Urgency, 'high');
    assert.ok(!body.includes('Nok'), 'the push service cannot read the name');
    sent.push({ to: sub.endpoint, ...JSON.parse(payload) });
    return { statusCode: 201 };
  };
  const app = await start({}, { sendPush, tweak: { ringAgainSeconds: 0.1, dropGraceSeconds: 0.05 } });
  try {
    const { a, b, roomId } = await app.pair();
    assert.match((await b.req('GET', '/api/me')).data.pushKey, /^[\w-]{87}$/);
    for (const bad of [phone('evil.example'), phone('localhost'), { endpoint: 'x' }, { ...phone(), keys: {} }, undefined]) {
      assert.equal((await b.req('POST', '/api/push', { subscription: bad })).data.error, 'bad_push');
    }
    const sub = phone();
    await b.req('POST', '/api/push', { subscription: sub, test: true });
    assert.deepEqual([sent[0].kind, sent[0].title], ['ready', '알림을 켰어요']);

    b.ws.close(); // the app is closed; the call keeps ringing all the same
    const { data: call } = await a.req('POST', `/api/rooms/${roomId}/call`);
    await new Promise((r) => setTimeout(r, 350));
    const rings = sent.filter((x) => x.kind === 'call');
    assert.ok(rings.length >= 3, `${rings.length} rings`);
    assert.equal(rings[0].title, 'Nok 님의 전화');
    assert.equal((await b.req('POST', `/api/calls/${call.id}/answer`)).data.status, 'active');
    const n = sent.length;
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(sent.length, n, 'quiet once answered');
    await a.req('POST', `/api/calls/${call.id}/end`);
    await app.service.idle();
    assert.equal(sent.length, n, 'an answered call is not a missed one');

    const { data: second } = await a.req('POST', `/api/rooms/${roomId}/call`);
    await a.req('POST', `/api/calls/${second.id}/end`);
    await app.service.idle();
    assert.deepEqual([sent.at(-1).kind, sent.at(-1).title], ['missed', 'Nok 님의 부재중 전화']);

    gone = true;
    const { data: third } = await a.req('POST', `/api/rooms/${roomId}/call`);
    await b.req('POST', `/api/calls/${third.id}/end`);
    await app.service.idle();
    assert.equal((await app.db.query('SELECT 1 FROM push_subscriptions')).length, 0, 'a phone that took its yes back is forgotten');
  } finally { await app.close(); }
});

test('friends see who has the app open, and strangers do not', async () => {
  const app = await start();
  try {
    const { a, b, roomId } = await app.pair();
    const c = await app.person('Other', 'th');
    b.ws.send(JSON.stringify({ type: 'here', visible: true, roomId: null }));
    await a.until((e) => e.type === 'presence' && e.present[b.id] === 'app');
    b.ws.send(JSON.stringify({ type: 'here', visible: true, roomId }));
    await a.until((e) => e.type === 'presence' && e.present[b.id] === 'room');
    b.ws.close();
    await a.until((e) => e.type === 'presence' && e.present[b.id] === null);
    assert.ok(!c.events.some((e) => e.type === 'presence'));
    c.ws.send('not json'); c.ws.send('null'); c.ws.send('{"type":"here","roomId":{}}');
    await c.until((e) => e.type === 'here');
  } finally { await app.close(); }
});

test('a phone with an old version of the app is told so in the call', async () => {
  const app = await start();
  try {
    const { a, b, roomId } = await app.pair();
    assert.equal(a.events[0].version, (await a.req('GET', '/api/me')).data.version);
    a.ws.send(JSON.stringify({ type: 'here', visible: true, roomId })); // new versions say this
    await a.until((e) => e.type === 'here');
    const { data: call } = await a.req('POST', `/api/rooms/${roomId}/call`);
    await b.req('POST', `/api/calls/${call.id}/answer`);
    assert.match((await b.until((e) => e.type === 'caption')).said, /예전 버전/);
    await app.service.idle();
    assert.ok(!a.events.some((e) => e.type === 'caption'));
  } finally { await app.close(); }
});
