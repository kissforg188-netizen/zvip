import { readFile } from 'node:fs/promises';
import * as webpush from 'web-push';
import { AppError } from './billing.js';

// Only the phone makers' own push services: the address comes from the browser and the server calls it.
const HOSTS = /^(fcm\.googleapis\.com|android\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[\w-]+\.push\.apple\.com|[\w-]+\.notify\.windows\.com)$/;
const maker = (endpoint) => new URL(endpoint).hostname.split('.').slice(-2)[0];

// Notifications that reach a phone while the app is closed.
export async function createPush({ db, send = webpush.sendNotification, subject }) {
  // One pair of keys for the whole life of the app: phones that said yes are tied to it.
  await db.query("INSERT INTO settings(key,value) VALUES('vapid',$1) ON CONFLICT (key) DO NOTHING", [JSON.stringify(webpush.generateVAPIDKeys())]);
  const keys = JSON.parse((await db.query("SELECT value FROM settings WHERE key='vapid'"))[0].value);
  const vapidDetails = { subject, ...keys };
  const words = {};
  const wordsFor = async (lang) => words[lang] ??= JSON.parse(await readFile(new URL(`../public/i18n/${lang}.json`, import.meta.url), 'utf8'));

  async function save(userId, sub) {
    let url;
    try { url = new URL(sub?.endpoint); } catch { throw new AppError('bad_push'); }
    if (url.protocol !== 'https:' || url.port || !HOSTS.test(url.hostname) || sub.endpoint.length > 1000) throw new AppError('bad_push');
    const { p256dh, auth } = sub.keys ?? {};
    if (!/^[\w-]{80,100}={0,2}$/.test(p256dh ?? '') || !/^[\w-]{20,30}={0,2}$/.test(auth ?? '')) throw new AppError('bad_push');
    await db.query(`INSERT INTO push_subscriptions(endpoint,user_id,p256dh,auth) VALUES($1,$2,$3,$4)
      ON CONFLICT (endpoint) DO UPDATE SET user_id=EXCLUDED.user_id,p256dh=EXCLUDED.p256dh,auth=EXCLUDED.auth`, [sub.endpoint, userId, p256dh, auth]);
    await db.query('DELETE FROM push_subscriptions WHERE user_id=$1 AND endpoint NOT IN (SELECT endpoint FROM push_subscriptions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 10)', [userId]);
  }
  const remove = (userId, endpoint) => db.query('DELETE FROM push_subscriptions WHERE user_id=$1 AND endpoint=$2', [userId, String(endpoint ?? '')]);

  // kind: 'call' while it rings, 'missed' afterwards, 'ready' right after the person turned notifications on.
  async function notify(userId, kind, { name = '', callId, endpoint } = {}) {
    const subs = await db.query('SELECT s.*,u.lang FROM push_subscriptions s JOIN users u ON u.id=s.user_id WHERE s.user_id=$1 AND ($2::text IS NULL OR s.endpoint=$2)', [userId, endpoint ?? null]);
    await Promise.all(subs.map(async (s) => {
      const w = await wordsFor(s.lang), fill = (key) => w[key]?.replace('{name}', name) ?? '';
      const payload = JSON.stringify({ kind, callId, title: fill(`push_${kind}`), body: fill(`push_${kind}_body`), decline: w.decline, answer: w.answer });
      const options = { vapidDetails, timeout: 10_000, urgency: 'high', TTL: kind === 'call' ? 20 : 86_400, ...(callId && { topic: callId.replaceAll('-', '') }) };
      try {
        const { statusCode } = await send({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, options);
        console.log(`push: ${kind} to ${s.lang} phone through ${maker(s.endpoint)}: ${statusCode}`);
      } catch (error) {
        console.log(`push: ${kind} to ${s.lang} phone through ${maker(s.endpoint)} failed: ${error.statusCode ?? error.code ?? error.message} ${String(error.body ?? '').slice(0, 120)}`);
        if ([404, 410].includes(error.statusCode)) await remove(userId, s.endpoint); // the phone took its yes back
      }
    }));
    return subs.length;
  }
  return { publicKey: keys.publicKey, save, remove, notify };
}
