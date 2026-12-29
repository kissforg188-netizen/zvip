import test from 'node:test';
import assert from 'node:assert/strict';
import { start, wav } from './helpers.js';
import { createMock } from '../src/providers/mock.js';
import { selfCheck } from '../src/selfcheck.js';

const run = (name, options, fn) => test(name, async () => {
  const app = await start(options.env, options);
  try { await fn(app); } finally { await app.close(); }
});
const send = (p, roomId, text, clientId = crypto.randomUUID()) => p.req('POST', `/api/rooms/${roomId}/messages`, { text, clientId });
const done = (e) => e.type === 'message' && e.message.status === 'done';

run('Thai reaches the Korean side in Korean, and Korean reaches the Thai side in Thai', {}, async ({ pair }) => {
  const { a, b, roomId } = await pair();
  await send(a, roomId, 'ผมจะไปโซลวันศุกร์นี้ครับ');
  assert.equal((await b.until(done)).message.translations.ko, '이번 주 금요일에 서울에 가요.');
  await send(b, roomId, '정말요? 몇 시에 도착하세요?');
  assert.equal((await a.until((e) => done(e) && e.message.lang === 'ko')).message.translations.th, 'จริงเหรอคะ ถึงกี่โมงคะ');
});

run('a message resent after a lost connection is stored once', {}, async ({ pair, service }) => {
  const { a, roomId } = await pair();
  const id = crypto.randomUUID();
  await Promise.all([send(a, roomId, 'สวัสดี', id), send(a, roomId, 'สวัสดี', id)]);
  await service.idle();
  assert.equal((await a.req('GET', `/api/rooms/${roomId}/messages`)).data.length, 1);
});

run('texts are free up to the daily number, then charged; a failed one is refunded and can be retried', {
  env: { FREE_TEXTS_PER_DAY: '1', TEXT_PRICE: '0.5' },
  provider: (() => { const m = createMock(); const ok = m.translate; m.fail = false; m.translate = (r) => { if (m.fail) throw new Error('down'); return ok(r); }; return globalThis.flaky = m; })(),
}, async ({ pair, service, billing }) => {
  const { a, roomId } = await pair();
  const left = async (text) => { const r = await send(a, roomId, text); await service.idle(); return [await billing.balance(a.id) / 1e6, r.data.id]; };
  assert.equal((await left('หนึ่ง'))[0], 10);
  assert.equal((await left('สอง'))[0], 9.5);
  flaky.fail = true;
  const [balance, failed] = await left('สาม');
  assert.equal(balance, 9.5);
  flaky.fail = false;
  assert.equal((await a.req('POST', `/api/messages/${failed}/retry`)).status, 200);
  await service.idle();
  assert.equal(await billing.balance(a.id), 9e6);
  assert.equal((await a.req('GET', `/api/rooms/${roomId}/messages`)).data.at(-1).status, 'done');
});

run('charges are safe to repeat and cannot overspend at the same moment', {}, async ({ person, billing }) => {
  const p = await person('Nok', 'th');
  await Promise.all([1, 2, 3].map(() => billing.charge(p.id, 1e6, 'call', 'same')));
  assert.equal(await billing.balance(p.id), 9e6);
  const results = await Promise.allSettled([1, 2, 3].map((i) => billing.charge(p.id, 4e6, 'call', `x${i}`)));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 2);
  assert.equal(await billing.balance(p.id), 1e6);
});

run('invites work once, not for the sender, and pairing twice keeps one room', {}, async ({ pair, person }) => {
  const { a, b, roomId } = await pair();
  const invite = async () => (await a.req('POST', '/api/invites')).data.token;
  const token = await invite();
  assert.equal((await a.req('POST', `/api/invites/${token}/accept`)).data.error, 'invite_own');
  assert.equal((await b.req('POST', `/api/invites/${token}/accept`)).data.roomId, roomId);
  const c = await person('Som', 'th');
  assert.equal((await c.req('POST', `/api/invites/${token}/accept`)).status, 404);
});

run('sign-up needs the code or an invite', { env: { SIGNUP_CODE: 'letmein' } }, async ({ person }) => {
  assert.equal((await person('X', 'th')).data.error, 'bad_code');
  const a = await person('Nok', 'th', { code: 'letmein' });
  const { token } = (await a.req('POST', '/api/invites')).data;
  assert.ok((await person('Min', 'ko', { invite: token })).id);
  assert.equal((await person('J', 'ja', { code: 'letmein' })).data.error, 'bad_language');
});

run('a device code opens the same account elsewhere, once, and the first browser stays signed in', {}, async ({ person, request, db }) => {
  const a = await person('Nok', 'th');
  const get = async () => (await a.req('POST', '/api/device-code')).data.code;
  const use = (code) => request(null, 'POST', '/api/device', { code });
  const old = await get();
  const code = await get();
  assert.equal((await use(old)).data.error, 'bad_device_code');
  const opened = await use(` ${code.slice(0, 5).toLowerCase()} ${code.slice(5)}`);
  assert.equal(opened.data.id, a.id);
  const cookie = opened.res.headers.get('set-cookie').split(';')[0];
  assert.equal((await request(cookie, 'GET', '/api/me')).data.user.id, a.id);
  assert.equal((await a.req('GET', '/api/me')).data.user.id, a.id);
  assert.equal((await use(code)).status, 403);
  const late = await get();
  await db.query("UPDATE device_codes SET expires_at=now()-interval '1 second'");
  assert.equal((await use(late)).status, 403);
  assert.equal((await request(null, 'POST', '/api/device-code')).status, 401);
});

run('strangers cannot read, write, call, answer or delete', {}, async ({ pair, person, request }) => {
  const { a, b, roomId } = await pair();
  const x = await person('Eve', 'th');
  const { data: call } = await a.req('POST', `/api/rooms/${roomId}/call`);
  for (const [m, p] of [['GET', `/api/rooms/${roomId}/messages`], ['POST', `/api/rooms/${roomId}/call`], ['POST', `/api/calls/${call.id}/answer`],
    ['POST', `/api/calls/${call.id}/end`], ['DELETE', `/api/calls/${call.id}/messages`]]) assert.equal((await x.req(m, p)).status, 404, p);
  assert.equal((await send(x, roomId, 'hi')).status, 404);
  assert.equal((await a.req('POST', `/api/calls/${call.id}/answer`)).status, 403);
  assert.equal((await b.req('POST', `/api/calls/${call.id}/answer`)).status, 200);
  assert.equal((await x.req('POST', `/api/calls/${call.id}/speech?id=12345678`, wav())).status, 404);
  assert.equal((await x.req('POST', `/api/calls/${call.id}/signal`, { talking: true })).status, 404);
  await a.req('POST', `/api/calls/${call.id}/signal`, { talking: true });
  assert.deepEqual((await b.until((e) => e.type === 'signal')).data, { talking: true });
  assert.ok(!a.events.some((e) => e.type === 'signal'));
  assert.equal((await request(null, 'GET', '/api/rooms')).status, 401);
  assert.equal((await a.req('POST', '/api/invites', {}, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await request(null, 'GET', '/..%2fpackage.json')).status, 404);
});

run('a call: speech is heard in the other language, billed to the caller, and deletable', { tweak: { minuteMs: 150 } }, async ({ pair, person, service, billing }) => {
  const { a, b, roomId } = await pair();
  const { data: call } = await a.req('POST', `/api/rooms/${roomId}/call`);
  await b.until((e) => e.type === 'call' && e.call.status === 'ringing');
  assert.equal((await b.req('POST', `/api/rooms/${roomId}/call`)).data.error, 'line_busy');
  await b.req('POST', `/api/calls/${call.id}/answer`);
  assert.equal((await a.req('POST', `/api/calls/${call.id}/speech?id=${crypto.randomUUID()}`, wav())).status, 202);
  const { message } = await b.until((e) => e.type === 'message' && e.message.callId === call.id && e.message.status === 'done');
  const voice = (p) => p.req('POST', `/api/calls/${call.id}/voice`, { messageId: message.id });
  const [{ data: { url } }, again] = await Promise.all([voice(b), voice(b)]);
  assert.equal(again.data.url, url, 'one sentence is voiced and paid for once');
  assert.equal((await voice(a)).status, 404, 'speakers do not hear themselves');
  assert.equal((await voice(await person('Mal', 'ko'))).status, 404);
  assert.equal((await b.req('GET', url)).res.headers.get('content-type'), 'audio/wav');
  assert.equal((await (await person('Eve', 'ko')).req('GET', url)).status, 404);
  await a.until((e) => e.type === 'balance' && e.balance === 7e6); // two minutes started
  await a.req('POST', `/api/calls/${call.id}/end`);
  await service.idle();
  const billed = await billing.balance(a.id);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(await billing.balance(a.id), billed, 'nothing is charged after hanging up');
  assert.equal(await billing.balance(b.id), 10e6);
  await b.req('DELETE', `/api/calls/${call.id}/messages`);
  await a.until((e) => e.type === 'call_deleted');
  assert.equal((await a.req('GET', `/api/rooms/${roomId}/messages`)).data.length, 0);
});

run('a call ends when credit runs out, after a warning', { env: { STARTER_CREDIT: '3' }, tweak: { minuteMs: 100 } }, async ({ pair, billing }) => {
  const { a, b, roomId } = await pair();
  const { data: call } = await a.req('POST', `/api/rooms/${roomId}/call`);
  await b.req('POST', `/api/calls/${call.id}/answer`);
  await a.until((e) => e.type === 'balance' && e.lastMinute);
  const { call: ended } = await b.until((e) => e.type === 'call' && e.call.status === 'ended');
  assert.deepEqual([ended.reason, ended.minutes], ['no_credit', 2]);
  assert.equal(await billing.balance(a.id), 0);
  assert.equal((await a.req('POST', `/api/rooms/${roomId}/call`)).data.error, 'no_credit');
});

run('an unanswered call ends free; a lost phone ends the call', { tweak: { ringSeconds: 0.15, dropGraceSeconds: 0.2 } }, async ({ pair, billing }) => {
  const { a, b, roomId } = await pair();
  await a.req('POST', `/api/rooms/${roomId}/call`);
  assert.equal((await b.until((e) => e.type === 'call' && e.call.status === 'ended')).call.reason, 'missed');
  assert.equal(await billing.balance(a.id), 10e6);
  const { data: call } = await a.req('POST', `/api/rooms/${roomId}/call`);
  await b.req('POST', `/api/calls/${call.id}/answer`);
  b.ws.close();
  assert.equal((await a.until((e) => e.type === 'call' && e.call.id === call.id && e.call.status === 'ended')).call.reason, 'dropped');
});

run('the daily cost cap stops new AI work', { env: { DAILY_COST_CAP: '0' } }, async ({ pair, service }) => {
  const { a, roomId } = await pair();
  await send(a, roomId, 'สวัสดี');
  await service.idle();
  await a.until((e) => e.type === 'error' && e.code === 'daily_cap');
  assert.equal((await a.req('POST', `/api/rooms/${roomId}/call`)).data.error, 'daily_cap');
});

run('another language works by turning it on', { env: { ENABLED_LANGS: 'th,ko,ja' } }, async ({ pair }) => {
  const { a, b, roomId } = await pair(['ja', 'th']);
  await send(a, roomId, 'こんにちは');
  assert.equal((await b.until(done)).message.translations.th, '[th] こんにちは');
});

run('top-ups need the admin token and count once', { env: { ADMIN_TOKEN: 'x'.repeat(24) } }, async ({ person, request }) => {
  const p = await person('Nok', 'th');
  const topup = (token) => request(null, 'POST', '/api/admin/topup', { userId: p.id, baht: 50, ref: 'slip-1' }, { Authorization: `Bearer ${token}` });
  assert.equal((await topup('wrong')).status, 404);
  assert.deepEqual((await topup('x'.repeat(24))).data, { added: true, balance: 60 });
  assert.deepEqual((await topup('x'.repeat(24))).data, { added: false, balance: 60 });
  assert.deepEqual((await p.req('GET', '/api/credit')).data.history.map((h) => h.kind), ['topup', 'starter']);
});

test('the icon is named in the language of the person adding it', async () => {
  const app = await start();
  try {
    const name = async (q) => (await app.request(null, 'GET', `/app.webmanifest${q}`)).data;
    assert.equal((await name('?lang=ko')).short_name, '통역 대화');
    assert.equal((await name('?lang=th')).short_name, 'คุยข้ามภาษา');
    assert.equal((await name('?lang=../x')).short_name, 'คุยข้ามภาษา');
    assert.equal((await name('?lang=ko')).icons.length, 4);
  } finally { await app.close(); }
});

test('the startup check repeats until it has passed, then stays quiet', async () => {
  const app = await start();
  try {
    const mock = createMock();
    let calls = 0, broken = true;
    const provider = { ...mock, translate: (r) => { calls++; if (broken) throw new Error('no model'); return mock.translate(r); } };
    const lines = [];
    const run = () => selfCheck({ db: app.db, config: app.config, provider, log: (l) => lines.push(l) });
    assert.equal(await run(), false);
    assert.match(lines[0], /th-ko FAILED .*no model/);
    broken = false;
    assert.equal(await run(), true);
    assert.equal(await run(), true);
    assert.equal(calls, 4);
  } finally { await app.close(); }
});

test('each person picks a ready-made voice of their gender, and the other side hears that one', async () => {
  const mock = createMock();
  const said = [];
  const app = await start({}, { provider: { ...mock, speak: (r) => { said.push([r.voice, r.voiceName, r.lang]); return mock.speak(r); } } });
  try {
    const { a, b, roomId } = await app.pair();
    const save = (more) => a.req('PATCH', '/api/me', { name: 'Nok', lang: 'th', voice: 'male', ...more });
    assert.equal((await save({ voiceName: 'Lyra' })).status, 400, 'a female voice for a man');
    assert.equal((await save({ voiceName: 'Dipper' })).status, 200);
    assert.equal((await a.req('GET', '/api/me')).data.user.voiceName, 'Dipper');
    assert.equal((await b.req('GET', '/api/rooms')).data[0].peer.voiceName, 'Dipper');
    await Promise.all([1, 2].map(() => a.req('GET', '/api/voices/Lyra/sample')));
    assert.equal((await a.req('GET', '/api/voices/Lyra/sample')).status, 200);
    assert.equal((await a.req('GET', '/api/voices/Nobody/sample')).status, 404);
    assert.deepEqual(said, [['female', 'Lyra', 'th']], 'a sample is made once');
    const { data: call } = await a.req('POST', `/api/rooms/${roomId}/call`);
    await b.req('POST', `/api/calls/${call.id}/answer`);
    await a.req('POST', `/api/calls/${call.id}/speech?id=${crypto.randomUUID()}`, wav());
    const { message } = await b.until((e) => done(e) && e.message.callId === call.id);
    await b.req('POST', `/api/calls/${call.id}/voice`, { messageId: message.id });
    assert.deepEqual(said[1], ['male', 'Dipper', 'ko']);
  } finally { await app.close(); }
});
