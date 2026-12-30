import http from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { timingSafeEqual, createHash } from 'node:crypto';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { AppError, createBilling } from './billing.js';
import { createService } from './service.js';
import { createMaxPlus } from './providers/maxplus.js';
import { createLive } from './providers/live.js';
import { createGoogle } from './providers/google.js';
import { createMock } from './providers/mock.js';
import { enabledLanguages } from './languages.js';
import { createPush } from './push.js';
import { selfCheck } from './selfcheck.js';

const PUBLIC = fileURLToPath(new URL('../public/', import.meta.url));
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const HEADERS = {
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'microphone=(self), camera=(self), geolocation=()',
  'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self'; img-src 'self' data:; worker-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};
const same = (a, b) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

async function readBody(req, limit) {
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > limit) throw new AppError('too_large', 413);
    parts.push(part);
  }
  return Buffer.concat(parts);
}
async function readJson(req) {
  try {
    const data = JSON.parse((await readBody(req, 20_000)).toString() || '{}');
    if (data && typeof data === 'object') return data;
  } catch (error) { if (error instanceof AppError) throw error; }
  throw new AppError('bad_json');
}
const cookieToken = (req) => /(?:^|;\s*)session=([\w-]+)/.exec(req.headers.cookie ?? '')?.[1];
const sameOrigin = (req) => {
  try { return new URL(req.headers.origin).host === req.headers.host; } catch { return false; }
};

// Changes whenever the app's own files do, so an app left open can tell that it is old.
async function appVersion() {
  const sum = createHash('sha256');
  for (const name of (await readdir(PUBLIC, { recursive: true })).sort()) if (MIME[extname(name)]) sum.update(name).update(await readFile(join(PUBLIC, name)));
  return sum.digest('hex').slice(0, 12);
}

export async function startServer(config, { provider, sendPush } = {}) {
  const languages = enabledLanguages(config.enabledLangs);
  const db = await openDb(config);
  const billing = createBilling(db, config);
  const ai = provider ?? (config.maxplus.key ? createMaxPlus(config) : createMock());
  const sockets = new Map(); // userId -> Set of sockets
  const push = (userId, event) => { for (const s of sockets.get(userId) ?? []) if (s.readyState === 1) s.send(JSON.stringify(event)); };
  const pushSound = (userId, pcm) => { for (const s of sockets.get(userId) ?? []) if (s.readyState === 1 && s.bufferedAmount < 500_000) s.send(pcm); };
  // Who has the app open on the screen: 'room' in the chat with that friend, 'app' anywhere else in the app.
  const presence = (userId, roomId) => {
    const seen = [...sockets.get(userId) ?? []].filter((s) => s.visible);
    return seen.some((s) => s.room === roomId) ? 'room' : seen.length ? 'app' : null;
  };
  const friends = (userId) => db.query('SELECT b.room_id,b.user_id FROM room_members a JOIN room_members b ON b.room_id=a.room_id AND b.user_id<>a.user_id WHERE a.user_id=$1', [userId]);
  async function tellPresence(userId) {
    for (const f of await friends(userId)) push(f.user_id, { type: 'presence', present: { [userId]: presence(userId, f.room_id) } });
  }
  const ear = config.google.key ? createGoogle(config.google, { cost: config.cost.turn, voicePerSecond: config.cost.voicePerSecond }) : null;
  const liveProvider = config.google.key ? createLive(config.google) : null;
  const phones = await createPush({ db, send: sendPush, subject: config.publicUrl });
  // Apps opened before version checks existed cannot renew themselves. The one place they show our words is the call's text box.
  const outdated = async (userId, call, peerId, lang) => {
    for (const s of sockets.get(userId) ?? []) console.log(`call: ${lang} phone has app version ${s.version ?? 'unknown'}, ${s.version === version ? 'the newest' : `newest is ${version}`}`);
    if (![...sockets.get(userId) ?? []].some((s) => s.visible === undefined)) return;
    console.log(`call: ${lang} phone runs an old version of the app`);
    const { old_app: said } = JSON.parse(await readFile(join(PUBLIC, `i18n/${lang}.json`), 'utf8'));
    push(userId, { type: 'caption', callId: call.id, speakerId: peerId, heard: said, said });
  };
  // Someone reads the translation, unless a phone of theirs asked for the voice. Old versions of the app always play it.
  const listensTo = (userId) => { const all = [...sockets.get(userId) ?? []].map((s) => s.listen); return all.length && all.every((l) => l === 'text') ? 'text' : 'voice'; };
  const service = createService({ outdated, listensTo, db, billing, provider: ai, liveProvider, ear, config, push, pushSound, notify: phones.notify });
  await service.recover();

  const tries = new Map(); // signups per address in the last ten minutes
  setInterval(() => tries.clear(), 600_000).unref();

  const version = await appVersion();
  const view = { version, languages, pushKey: phones.publicKey, demo: ai.name === 'mock', iceServers: config.iceServers, voices: config.maxplus.voices, prices: { callMinute: config.price.callMinute, text: config.price.text, freeTextsPerDay: config.price.freeTextsPerDay } };

  async function api(req, res, url) {
    const path = url.pathname.slice(4);
    const m = req.method;
    const send = (data, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)); };

    if (path.startsWith('/admin/')) {
      const given = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
      if (!config.adminToken || !given || !same(given, config.adminToken)) throw new AppError('not_found', 404);
      if (m === 'GET' && path === '/admin/summary') return send(await billing.summary());
      if (m === 'GET' && path === '/admin/users') {
        const users = await db.query('SELECT u.id,u.name,u.lang,u.created_at,COALESCE(SUM(l.amount),0) AS balance FROM users u LEFT JOIN ledger l ON l.user_id=u.id GROUP BY u.id ORDER BY u.created_at DESC LIMIT 200');
        return send(users.map((u) => ({ ...u, balance: Number(u.balance) / 1e6 })));
      }
      if (m === 'POST' && path === '/admin/topup') {
        const { userId, baht, ref } = await readJson(req);
        if (!Number.isFinite(baht) || baht <= 0 || baht > 100_000 || !/^[\w.-]{4,80}$/.test(ref ?? '')) throw new AppError('bad_topup');
        if (!(await db.query('SELECT 1 FROM users WHERE id=$1', [userId])).length) throw new AppError('not_found', 404);
        const added = await billing.credit(userId, Math.round(baht * 1e6), 'topup', `topup:${ref}`);
        push(userId, { type: 'balance', balance: await billing.balance(userId) });
        return send({ added, balance: await billing.balance(userId) / 1e6 });
      }
      throw new AppError('not_found', 404);
    }

    if (m !== 'GET' && !sameOrigin(req)) throw new AppError('bad_origin', 403);
    let match;
    if (m === 'GET' && (match = /^\/invites\/([\w-]{20,64})$/.exec(path))) return send({ invite: await service.inviteInfo(match[1]) ?? null });
    if (m === 'POST' && (path === '/signup' || path === '/device')) {
      const ip = req.socket.remoteAddress;
      const n = (tries.get(ip) ?? 0) + 1;
      tries.set(ip, n);
      if (n > 30) throw new AppError('slow_down', 429);
      const body = await readJson(req);
      const token = path === '/device' ? await service.useDeviceCode(body.code) : (await service.signup(body, body)).token;
      res.setHeader('Set-Cookie', `session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000${config.production ? '; Secure' : ''}`);
      return send({ id: (await service.userByToken(token)).id });
    }

    const user = await service.userByToken(cookieToken(req));
    if (m === 'GET' && path === '/me') return send({ ...view, user: user ? { ...user, balance: await billing.balance(user.id) } : null });
    if (!user) throw new AppError('signed_out', 401);

    if (m === 'PATCH' && path === '/me') { await service.updateProfile(user.id, await readJson(req)); return send({}); }
    if (path === '/push' && (m === 'POST' || m === 'DELETE')) {
      const { subscription, test } = await readJson(req);
      if (m === 'DELETE') { await phones.remove(user.id, subscription?.endpoint); return send({}); }
      await phones.save(user.id, subscription);
      if (test) await phones.notify(user.id, 'ready', { endpoint: subscription.endpoint });
      return send({});
    }
    if (m === 'GET' && path === '/credit') return send({ balance: await billing.balance(user.id), history: await billing.history(user.id) });
    if (m === 'POST' && path === '/device-code') return send({ code: await service.createDeviceCode(user.id) });
    if (m === 'POST' && path === '/invites') return send({ token: await service.createInvite(user.id) });
    if (m === 'POST' && (match = /^\/invites\/([\w-]{20,64})\/accept$/.exec(path))) return send({ roomId: await service.acceptInvite(user.id, match[1]) });
    if (m === 'GET' && path === '/rooms') return send(await service.listRooms(user.id));
    if ((match = /^\/rooms\/([\w-]{36})\/messages$/.exec(path))) {
      if (m === 'POST') return send(await service.sendText(user.id, match[1], await readJson(req)));
      const before = Number(url.searchParams.get('before')) || undefined;
      if (m === 'GET') return send(await service.listMessages(user.id, match[1], { before, callId: url.searchParams.get('call') || undefined }));
    }
    if (m === 'POST' && (match = /^\/messages\/([\w-]{36})\/retry$/.exec(path))) return send(await service.retryText(user.id, match[1]));
    if (m === 'POST' && (match = /^\/rooms\/([\w-]{36})\/call$/.exec(path))) return send(await service.startCall(user.id, match[1]));
    if ((match = /^\/calls\/([\w-]{36})\/(answer|end|speech|voice|signal|messages)$/.exec(path))) {
      if (m === 'POST' && match[2] === 'answer') return send(await service.answerCall(user.id, match[1]));
      if (m === 'POST' && match[2] === 'end') { await service.hangUp(user.id, match[1]); return send({}); }
      if (m === 'POST' && match[2] === 'speech') {
        await service.utterance(user.id, match[1], await readBody(req, 1_100_000), url.searchParams.get('id'));
        return send({}, 202);
      }
      if (m === 'POST' && match[2] === 'signal') { await service.signal(user.id, match[1], await readJson(req)); return send({}); }
      if (m === 'POST' && match[2] === 'voice') return send(await service.voiceMessage(user.id, match[1], String((await readJson(req)).messageId ?? '')));
      if (m === 'DELETE' && match[2] === 'messages') { await service.deleteCallMessages(user.id, match[1]); return send({}); }
    }
    if (m === 'GET' && (match = /^\/voices\/(\w{1,30})\/sample$/.exec(path))) {
      const a = await service.voiceSample(user, match[1]);
      res.writeHead(200, { 'Content-Type': a.mime, 'Content-Length': a.data.length, 'Cache-Control': 'private, max-age=86400' });
      return res.end(a.data);
    }
    if (m === 'GET' && (match = /^\/audio\/([\w-]{36})$/.exec(path))) {
      const a = await service.getAudio(user.id, match[1]);
      res.writeHead(200, { 'Content-Type': a.mime, 'Cache-Control': 'no-store' });
      return res.end(a.data);
    }
    throw new AppError('not_found', 404);
  }

  // The icon carries the app's name in the visitor's language.
  async function manifest(res, lang) {
    const read = async (name) => JSON.parse(await readFile(join(PUBLIC, name), 'utf8'));
    const data = await read('app.webmanifest');
    if (config.enabledLangs.includes(lang)) {
      const words = await read(`i18n/${lang}.json`).catch(() => ({}));
      Object.assign(data, { lang, name: words.app ?? data.name, short_name: words.icon_name ?? data.short_name });
    }
    res.writeHead(200, { 'Content-Type': MIME['.webmanifest'], 'Cache-Control': 'no-cache' });
    res.end(JSON.stringify(data));
  }

  async function file(res, pathname) {
    const rel = pathname === '/' || pathname.startsWith('/i/') ? 'index.html' : decodeURIComponent(pathname);
    const full = normalize(join(PUBLIC, rel));
    if (!full.startsWith(PUBLIC.endsWith(sep) ? PUBLIC : PUBLIC + sep) || !MIME[extname(full)]) throw new AppError('not_found', 404);
    const data = await readFile(full).catch(() => { throw new AppError('not_found', 404); });
    res.writeHead(200, { 'Content-Type': MIME[extname(full)], 'Cache-Control': 'no-cache' });
    res.end(data);
  }

  const server = http.createServer(async (req, res) => {
    for (const [k, v] of Object.entries(HEADERS)) res.setHeader(k, v);
    try {
      const url = new URL(req.url, 'http://local');
      if (url.pathname === '/healthz') { await db.query('SELECT 1'); return res.end('ok'); }
      if (url.pathname.startsWith('/api/')) return await api(req, res, url);
      if (req.method !== 'GET') throw new AppError('not_found', 404);
      if (url.pathname === '/app.webmanifest') return await manifest(res, url.searchParams.get('lang'));
      await file(res, url.pathname);
    } catch (error) {
      const known = error instanceof AppError;
      if (!known) console.error(req.method, req.url.split('?')[0].replace(/^\/i\/.*/, '/i/…'), error);
      if (res.headersSent) return res.end();
      res.writeHead(known ? error.status : 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: known ? error.code : 'server_error' }));
    }
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 16_384 });
  server.on('upgrade', async (req, socket, head) => {
    socket.on('error', () => {});
    try {
      const user = req.url === '/ws' && sameOrigin(req) && await service.userByToken(cookieToken(req));
      if (!user) return socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
      wss.handleUpgrade(req, socket, head, async (ws) => {
        const mine = sockets.get(user.id) ?? new Set();
        sockets.set(user.id, mine.add(ws));
        ws.alive = true;
        ws.on('pong', () => { ws.alive = true; });
        ws.on('error', () => {});
        ws.on('message', (data, binary) => {
          if (binary) { if (data.length % 2 === 0) service.hearSound(user.id, data); return; }
          let said; try { said = JSON.parse(data); } catch { return; }
          if (said?.type !== 'here') return;
          ws.send('{"type":"here"}'); // tells the phone the line is really open
          ws.version = String(said.version ?? '').replace(/[^\w.-]/g, '').slice(0, 20) || undefined;
          ws.listen = said.listen === 'text' ? 'text' : 'voice';
          const visible = said.visible === true, room = typeof said.roomId === 'string' ? said.roomId : null;
          if (ws.visible === visible && ws.room === room) return;
          Object.assign(ws, { visible, room });
          tellPresence(user.id).catch(console.error);
        });
        ws.on('close', () => {
          mine.delete(ws);
          if (!closing && ws.visible) tellPresence(user.id).catch(console.error);
          if (!mine.size) { sockets.delete(user.id); if (!closing) service.onOffline(user.id).catch(console.error); }
        });
        const call = await service.onOnline(user.id).catch(() => null);
        const present = Object.fromEntries((await friends(user.id).catch(() => [])).map((f) => [f.user_id, presence(f.user_id, f.room_id)]));
        ws.send(JSON.stringify({ type: 'hello', version, call, present }));
      });
    } catch (error) { console.error('upgrade', error); socket.destroy(); }
  });
  let closing = false;
  const beat = setInterval(() => {
    for (const ws of wss.clients) { if (!ws.alive) ws.terminate(); else { ws.alive = false; ws.ping(); } }
  }, 15_000);

  await new Promise((resolve) => server.listen(config.port, resolve));
  return {
    port: server.address().port, service, billing, db, provider: ai, liveProvider,
    async close() {
      closing = true;
      clearInterval(beat); service.stop();
      for (const ws of wss.clients) ws.terminate();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await service.idle();
      await db.close();
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const config = loadConfig();
  const app = await startServer(config);
  import('./grant.js').then((m) => m.grant(app)).catch((error) => console.error('grant', error));
  if (config.maxplus.key) import('./bench.js').then((m) => m.bench(config, app.db, app.provider, createBilling(app.db, config))).catch((error) => console.error('bench', error));
  if (config.maxplus.key) selfCheck({ db: app.db, config, provider: app.provider }).catch((error) => console.error('selfcheck', error));
  if (config.google.calls === 'live' && config.google.key && config.maxplus.key) import('./livecheck.js').then((m) => m.liveCheck({ db: app.db, config, live: app.liveProvider })).catch((error) => console.error('livecheck', error));
  console.log(`http://localhost:${app.port}${config.maxplus.key ? '' : '  (demo mode: no MAXPLUS_API_KEY, translations are simulated)'}`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => app.close().then(() => process.exit(0)));
}
