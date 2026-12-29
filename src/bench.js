// Temporary: measures Gemini on the live server once per key pool. Remove after choosing.
export async function bench({ key, baseUrl }, db) {
  const log = (name, ms, note) => console.log(`bench: ${name} | ${ms} ms | ${note}`);
  const run = async (name, fn) => {
    const began = Date.now();
    try { const { note, value } = await fn(); log(name, Date.now() - began, note); return value; }
    catch (error) { log(name, Date.now() - began, `FAILED ${error.message}`.slice(0, 300)); }
  };
  const get = async (path, body) => {
    const res = await fetch(baseUrl + path, { ...(body && { method: 'POST', body: JSON.stringify(body) }), headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(40_000) });
    if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`);
    return res;
  };
  const input = 'พรุ่งนี้ผมว่างตอนบ่ายสามโมง เราไปกินข้าวกันไหมครับ';
  const rules = 'You translate live Thai speech to Korean. Write natural spoken Korean in 해요 style.';
  const ask = async (model, parts, generationConfig) => {
    const d = await (await get(`/v1beta/models/${model}:generateContent`, { systemInstruction: { parts: [{ text: rules }] }, contents: [{ role: 'user', parts }], generationConfig })).json();
    return { note: `${(d.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join('').replace(/\n+/g, ' / ')} | ${JSON.stringify(d.usageMetadata ?? {}).slice(0, 260)}`, value: true };
  };
  let wav;
  {
    const list = await get('/v1/models').then((r) => r.json()).then((d) => d.data.map((m) => m.id).sort()).catch(() => []);
    const model = list.find((m) => m === 'gemini-3.8-flash');
    const setup = `bench2:${list.join(',')}`;
    if (!model || (await db.query('SELECT 1 FROM checks WHERE setup=$1', [setup])).length) return;
    await db.query('INSERT INTO checks (setup) VALUES ($1) ON CONFLICT DO NOTHING', [setup]);
    log('pool', 0, list.join(' '));
    wav ??= await run('tts wav', async () => {
      const task = JSON.parse(await (await get('/v1/speech/generations', { channel_slug: 'speak', model: 'gemini-tts', input, voice: 'Orbit', response_format: 'wav' })).text());
      const value = Buffer.from(await (await get(`/v1/speech/generations/${task.id}/content`)).arrayBuffer());
      return { note: `${value.length} bytes`, value };
    });
    for (const thinkingConfig of [{ thinkingLevel: 'minimal' }, { thinkingLevel: 'low' }]) {
      const name = thinkingConfig.thinkingLevel;
      for (let n = 0; n < 2; n++) {
        await run(`text ${name}`, () => ask(model, [{ text: `Reply with the translation only.\n<message>\n${input}\n</message>` }], { thinkingConfig }));
        if (wav) await run(`hear ${name}`, () => ask(model, [{ inlineData: { mimeType: 'audio/wav', data: wav.toString('base64') } }, { text: 'Reply as two lines: the Thai transcript, then the Korean translation. Nothing else.' }], { thinkingConfig }));
      }
    }
    console.log('bench: done');
  }
}
