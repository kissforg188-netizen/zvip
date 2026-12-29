// Temporary: compares the speed of the speech and translation models. Remove after choosing.
export async function bench({ key, baseUrl }) {
  const auth = { Authorization: `Bearer ${key}` };
  const log = (name, ms, note) => console.log(`bench: ${name} | ${ms} ms | ${note}`);
  const run = async (name, fn) => {
    const began = Date.now();
    try { const { note, value } = await fn(); log(name, Date.now() - began, note); return value; }
    catch (error) { log(name, Date.now() - began, `FAILED ${error.message}`.slice(0, 260)); }
  };
  const get = async (path, init = {}) => {
    const res = await fetch(baseUrl + path, { ...init, headers: { ...auth, ...init.headers }, signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`);
    return res;
  };
  const json = (body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' }, body: JSON.stringify(body) });
  const models = await run('models', async () => { const d = await (await get('/v1/models')).json(); const ids = d.data.map((m) => m.id); return { note: ids.join(' '), value: ids }; }) ?? [];
  const system = 'You translate live Thai speech to Korean. Write natural spoken Korean in polite 해요 style. Reply with the translation only.';
  const text = '<message>\nพรุ่งนี้ผมว่างตอนบ่ายสามโมง เราไปกินข้าวกันไหมครับ\n</message>';
  const claude = (extra) => async () => {
    const d = await (await get('/v1/messages', json({ max_tokens: 2000, system, messages: [{ role: 'user', content: text }], ...extra }))).json();
    return { note: `${d.content.filter((c) => c.type === 'text').map((c) => c.text).join('')} | in ${d.usage.input_tokens} out ${d.usage.output_tokens}` };
  };
  const variants = {
    'sonnet as now': { model: 'claude-sonnet-5-5' },
    'sonnet low': { model: 'claude-sonnet-5-5', output_config: { effort: 'low' } },
    'sonnet no thinking': { model: 'claude-sonnet-5-5', thinking: { type: 'between_tools' }, output_config: { effort: 'low' } },
    'haiku no thinking': { model: 'claude-haiku-5-5', thinking: { type: 'disabled' }, output_config: { effort: 'low' } },
  };
  for (const [name, extra] of Object.entries(variants)) {
    if (models.includes(extra.model)) for (let i = 0; i < 3; i++) await run(name, claude(extra));
  }
  const speak = (body) => async () => {
    const began = Date.now();
    const task = JSON.parse(await (await get('/v1/speech/generations', json({ channel_slug: 'speak', ...body }))).text());
    if (task.status !== 'completed') throw new Error(JSON.stringify(task).slice(0, 200));
    const made = Date.now() - began;
    const audio = Buffer.from(await (await get(`/v1/speech/generations/${task.id}/content`)).arrayBuffer());
    return { note: `made ${made} ms, then download; ${audio.length} bytes`, value: audio };
  };
  const input = 'พรุ่งนี้ผมว่างตอนบ่ายสามโมง เราไปกินข้าวกันไหมครับ';
  const wav = await run('tts gemini wav', speak({ model: 'gemini-tts', input, voice: 'Orbit', response_format: 'wav' }));
  await run('tts gemini opus', speak({ model: 'gemini-tts', input, voice: 'Orbit', response_format: 'opus' }));
  if (wav) {
    for (const model of ['gemini-stt', 'gemini-stt', 'muse-asr', 'muse-asr']) {
      await run(`stt ${model}`, async () => {
        const form = new FormData();
        for (const [k, v] of Object.entries({ channel_slug: 'speak', model, language: 'th' })) form.set(k, v);
        form.set('file', new Blob([wav], { type: 'audio/wav' }), 'speech.wav');
        const task = JSON.parse(await (await get('/v1/speech/generations', { method: 'POST', body: form })).text());
        return { note: task.text ?? JSON.stringify(task).slice(0, 200) };
      });
    }
    // One call that hears and translates: only on keys whose pool has Gemini.
    const gemini = models.filter((m) => /^gemini-[\d.]+-(flash|hydrogen|argon|neon)$/.test(m));
    const ask = 'Transcribe the Thai speech, then translate it to natural spoken Korean in 해요 style. Reply as two lines: the transcript, then the translation. Nothing else.';
    for (const model of gemini) {
      for (const thinkingConfig of [{ thinkingLevel: 'low' }, { thinkingLevel: 'minimal' }, { thinkingBudget: 0 }]) {
        await run(`${model} hear+translate ${JSON.stringify(thinkingConfig)}`, async () => {
          const d = await (await get(`/v1beta/models/${model}:generateContent`, json({ contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'audio/wav', data: wav.toString('base64') } }, { text: ask }] }], generationConfig: { thinkingConfig } }))).json();
          return { note: `${(d.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join('').replace(/\n+/g, ' / ')} | ${JSON.stringify(d.usageMetadata ?? {}).slice(0, 120)}` };
        });
      }
    }
  }
  console.log('bench: done');
}
