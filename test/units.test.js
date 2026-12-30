import test from 'node:test';
import { pitch, whoSpeaks } from '../src/pitch.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadConfig } from '../src/config.js';
import { detectLanguage } from '../src/languages.js';
import { createMaxPlus } from '../src/providers/maxplus.js';
import { createGate, createLimiter } from '../src/providers/limiter.js';
import { wavSeconds } from '../src/service.js';
import { SentenceDetector, findVoice } from '../public/voice.js';
import { wav } from './helpers.js';

test('the typed language is recognised by its letters', () => {
  const d = (text, own = 'th') => detectLanguage(text, own, ['th', 'ko']);
  assert.equal(d('안녕하세요'), 'ko');
  assert.equal(d('สวัสดี', 'ko'), 'th');
  assert.equal(d('แปลว่า 안녕 ใช่ไหมครับ'), 'th');
  assert.equal(d('123 OK 😀'), 'th');
});

test('only the recording format the app makes is accepted', () => {
  assert.equal(wavSeconds(wav(2)), 2);
  for (const bad of [Buffer.from('nope'), wav(0.1), wav(40)]) assert.throws(() => wavSeconds(bad), /bad_audio/);
});

test('production refuses to start without a sign-up code', () => {
  assert.throws(() => loadConfig({ NODE_ENV: 'production' }), /SIGNUP_CODE/);
});

test('the limiter gives up when the wait is too long', async () => {
  const take = createLimiter(2, { maxWaitMs: 20 });
  await take(); await take();
  await assert.rejects(take(), /busy/);
});

test('requests to MaxPlus have the documented shape, and cost is computed', async () => {
  const calls = [];
  const replies = [
    { data: [{ id: 'claude-opus-5-5' }, { id: 'claude-sonnet-5-5' }] },
    { content: [{ type: 'text', text: ' 안녕하세요 ' }], usage: { input_tokens: 200, output_tokens: 20 } },
    { status: 'completed', text: 'สวัสดี', id: 'a' }, { status: 'completed', id: 'job/1' }, 'MP3'];
  const ai = createMaxPlus(loadConfig({ MAXPLUS_API_KEY: 'k1', MAXPLUS_SPEECH_KEY: 'k2' }), async (url, init) => {
    calls.push({ url, ...init });
    const r = replies.shift();
    return new Response(typeof r === 'string' ? r : `  ${JSON.stringify(r)}`);
  });
  const t = await ai.translate({ text: 'สวัสดี', from: 'th', to: 'ko', speaker: { voice: 'male' }, context: [] });
  assert.deepEqual([t.text, t.model, t.cost], ['안녕하세요', 'claude-sonnet-5-5', 180000]);
  const heard = await ai.transcribe({ audio: wav(1), seconds: 1, lang: 'th' });
  assert.deepEqual([heard.text, heard.units, heard.cost], ['สวัสดี', 5, 10000]);
  const voice = await ai.speak({ text: '안녕하세요', voice: 'female', voiceName: 'Lyra' });
  assert.deepEqual([voice.audio.toString(), voice.cost], ['MP3', 16700]);
  assert.deepEqual(calls.map((c) => [c.url.replace('https://api.maxplus-ai.cc', ''), c.headers.Authorization]), [
    ['/v1/models', 'Bearer k1'], ['/v1/messages', 'Bearer k1'], ['/v1/speech/generations', 'Bearer k2'], ['/v1/speech/generations', 'Bearer k2'], ['/v1/speech/generations/job%2F1/content', 'Bearer k2']]);
  assert.equal(calls[2].body.get('language'), 'th');
  assert.deepEqual(JSON.parse(calls[3].body), { channel_slug: 'speak', model: 'gemini-tts', input: '안녕하세요', voice: 'Lyra', response_format: 'mp3' });
});

test('the phone voice speaks the language, and the right gender when its name tells', () => {
  const v = (name, lang, localService = true) => ({ name, lang, localService });
  const voices = [v('Samantha', 'en-US'), v('Google 한국의', 'ko-KR', false), v('Microsoft Heami', 'ko-KR'), v('Microsoft InJoon', 'ko_KR')];
  assert.equal(findVoice('ko', true, voices).name, 'Microsoft InJoon');
  assert.equal(findVoice('ko', false, voices).name, 'Microsoft Heami');
  assert.equal(findVoice('th', false, voices), null);
});

test('a sentence survives a passing failure, and a refused request is not repeated', async () => {
  const seen = [];
  const make = (statuses) => createMaxPlus(loadConfig({ MAXPLUS_API_KEY: 'k', TRANSLATE_MODEL: 'claude-sonnet-5-5' }), async (url) => {
    const status = statuses.shift(); seen.push(status);
    return new Response(JSON.stringify({ status: 'completed', text: 'ดี', content: [{ type: 'text', text: '좋아요' }] }), { status });
  });
  assert.equal((await make([429, 200]).transcribe({ audio: wav(1), seconds: 1, lang: 'th' })).text, 'ดี');
  assert.equal((await make([503, 200]).translate({ text: 'ดี', from: 'th', to: 'ko', speaker: { voice: 'male' }, context: [] })).text, '좋아요');
  await assert.rejects(make([400]).transcribe({ audio: wav(1), seconds: 1, lang: 'th' }), /provider_error/);
  assert.deepEqual(seen, [429, 200, 503, 200, 400]);
});

test('a man and a woman sharing a phone are told apart by pitch', () => {
  const voice = (hz, noise = 0.1) => { // a buzz with weak lowest tone, as a phone passes it on
    const b = Buffer.alloc(64_000);
    for (let i = 0; i < 32_000; i++) { let v = (Math.random() * 2 - 1) * noise; for (let k = 1; k < 9; k++) v += Math.sin(2 * Math.PI * hz * (1 + 0.05 * Math.sin(i / 3000)) * k * i / 16_000) * (k === 1 ? 0.3 : 1 / k); b.writeInt16LE(Math.round(v * 7000), i * 2); }
    return b;
  };
  for (const hz of [95, 120, 150, 210, 240]) assert.ok(Math.abs(pitch(voice(hz)) - hz) < hz * 0.12, `${hz}: ${pitch(voice(hz))}`);
  assert.equal(pitch(Buffer.alloc(64_000)), 0);
  assert.deepEqual([whoSpeaks(120, 'male'), whoSpeaks(220, 'male'), whoSpeaks(220, 'female'), whoSpeaks(120, 'female'), whoSpeaks(0, 'female'), whoSpeaks(160, 'female', 'male')], ['male', 'female', 'female', 'male', 'female', 'male']);
});

test('no more than the allowed number of jobs run at once', async () => {
  const pass = createGate(3);
  let now = 0, most = 0;
  await Promise.all(Array.from({ length: 10 }, () => pass(async () => { most = Math.max(most, ++now); await new Promise((r) => setTimeout(r, 2)); now--; })));
  assert.equal(most, 3);
});

test('making voices never holds up hearing', async () => {
  const pass = createGate(3), order = [], open = [];
  const job = (name) => () => { order.push(name); return new Promise((r) => open.push(r)); };
  for (const n of ['v1', 'v2', 'v3']) pass(job(n), true);
  pass(job('h1')); pass(job('h2'));
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(order, ['v1', 'v2', 'h1']);
  open[0]();
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(order, ['v1', 'v2', 'h1', 'h2']);
});

test('speech is cut into sentences at pauses, and noise alone sends nothing', () => {
  const sent = [];
  const d = new SentenceDetector(48000, (w) => sent.push(Buffer.from(w)));
  const feed = (seconds, level) => { for (let i = 0; i < seconds / 0.03; i++) d.push(Float32Array.from({ length: 1440 }, (_, j) => level * Math.sin(j / 8))); };
  feed(2, 0.004); assert.equal(sent.length, 0);
  feed(1.5, 0.2); feed(0.4, 0.002); feed(1, 0.2); feed(1.2, 0.002); // a short breath does not split
  feed(1, 0.2); feed(1, 0.002);
  assert.equal(sent.length, 2);
  assert.ok(Math.abs(wavSeconds(sent[0]) - 4) < 0.2, String(wavSeconds(sent[0])));
});

test('the other voice leaking into the microphone starts nothing, talking over it does', () => {
  const sent = [], d = new SentenceDetector(48000, (w) => sent.push(w));
  const feed = (seconds, level, floor) => { for (let i = 0; i < seconds / 0.03; i++) d.push(Float32Array.from({ length: 1440 }, (_, j) => level * Math.sin(j / 8)), floor); };
  feed(1, 0.002); feed(2, 0.03, 0.05); feed(1, 0.002); assert.equal(sent.length, 0);
  feed(1.5, 0.2, 0.05); feed(1, 0.002); assert.equal(sent.length, 1);
});

test('every screen text exists in all three files with the same placeholders', () => {
  const read = (l) => JSON.parse(readFileSync(new URL(`../public/i18n/${l}.json`, import.meta.url)));
  const holes = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, (v.match(/\{\w+\}/g) ?? []).sort().join()]));
  assert.deepEqual(holes(read('th')), holes(read('en')));
  assert.deepEqual(holes(read('ko')), holes(read('en')));
  const used = [...readFileSync(new URL('../public/app.js', import.meta.url), 'utf8').matchAll(/\bt\('(\w+)'/g)].map((m) => m[1]);
  for (const key of used) assert.ok(read('en')[key], key);
});
