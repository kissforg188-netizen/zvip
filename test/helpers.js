import { loadConfig } from '../src/config.js';
import { startServer } from '../src/server.js';

export const wav = (seconds = 1) => {
  const n = Math.round(seconds * 32000);
  const b = Buffer.alloc(44 + n);
  b.write('RIFF', 0); b.write('WAVEfmt ', 8); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16000, 24); b.writeUInt16LE(16, 34); b.write('data', 36);
  return b;
};
export async function start(env = {}, { provider, tweak, sendPush } = {}) {
  const config = loadConfig({ PORT: '0', DATA_DIR: 'memory://', DATABASE_URL: process.env.TEST_DATABASE_URL, ...env });
  Object.assign(config, tweak);
  const app = await startServer(config, { provider, sendPush });
  const origin = `http://localhost:${app.port}`;
  const request = async (cookie, method, path, body, headers = {}) => {
    const res = await fetch(origin + path, { method, headers: { Origin: origin, ...(cookie && { Cookie: cookie }), ...headers }, body: Buffer.isBuffer(body) ? body : body && JSON.stringify(body) });
    const text = await res.text();
    let data = text;
    try { data = JSON.parse(text); } catch { /* audio */ }
    return { status: res.status, data, res };
  };
  async function person(name, lang, extra = {}) {
    const { data, res, status } = await request(null, 'POST', '/api/signup', { name, lang, voice: 'male', ...extra });
    if (status !== 200) return { status, data };
    const cookie = res.headers.get('set-cookie').split(';')[0];
    const events = [];
    const ws = new (await import('ws')).default(`ws://localhost:${app.port}/ws`, { headers: { Cookie: cookie, Origin: origin } });
    ws.on('message', (m, binary) => { if (!binary) events.push(JSON.parse(m)); });
    await new Promise((ok, no) => { ws.once('message', ok); ws.once('error', no); });
    return { id: data.id, cookie, events, ws, req: (m, p, b, h) => request(cookie, m, p, b, h),
      until: async (test, ms = 3000) => {
        for (const end = Date.now() + ms; Date.now() < end;) { const hit = events.find(test); if (hit) return hit; await new Promise((r) => setTimeout(r, 10)); }
        throw new Error(`event never came; got ${JSON.stringify(events.map((e) => e.type))}`);
      } };
  }
  async function pair(langs = ['th', 'ko']) {
    const a = await person('Nok', langs[0]);
    const b = await person('Min', langs[1]);
    const { token } = (await a.req('POST', '/api/invites')).data;
    const { roomId } = (await b.req('POST', `/api/invites/${token}/accept`)).data;
    return { a, b, roomId };
  }
  return { ...app, origin, request, person, pair, config };
}
