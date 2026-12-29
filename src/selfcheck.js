import { createHash } from 'node:crypto';

// With a new key or model, tries one real sentence each way and one spoken round trip, and logs
// what came back and how long it took. Costs about 0.1 baht and is not repeated once it has passed.
export async function selfCheck({ db, config, provider, log = console.log }) {
  const { key, speechKey, sttModel, ttsModel, voices } = config.maxplus;
  const translateModel = await provider.translateModel?.();
  const setup = createHash('sha256').update(JSON.stringify(['v2', key, speechKey, translateModel, sttModel, ttsModel, { male: voices.male[0], female: voices.female[0] }])).digest('hex');
  if ((await db.query('SELECT 1 FROM checks WHERE setup = $1', [setup])).length) return true;
  let ok = true;
  const step = async (name, run) => {
    const began = Date.now();
    try {
      const { note, value } = await run();
      log(`selfcheck: ${name} ok ${Date.now() - began} ms: ${note}`);
      return value;
    } catch (error) {
      ok = false;
      log(`selfcheck: ${name} FAILED ${Date.now() - began} ms: ${error.code ?? error.message}`);
    }
  };
  const speaker = { voice: 'male' };
  const translate = async (from, to, text) => {
    const r = await provider.translate({ text, from, to, speaker, context: [] });
    return { note: `${text} -> ${r.text}`, value: r.text };
  };
  const korean = await step('th-ko', () => translate('th', 'ko', 'ผมจะไปโซลวันศุกร์นี้ครับ'));
  await step('ko-th', () => translate('ko', 'th', '정말요? 몇 시에 도착하세요?'));
  for (const voice of ['male', 'female']) {
    const voiced = await step(`speak ${voice}`, async () => {
      const value = await provider.speak({ text: korean ?? '안녕하세요, 반갑습니다.', voice, lang: 'ko' });
      return { note: `${value.audio.length} bytes`, value };
    });
    if (voiced && voice === 'male') {
      await step('listen', async () => ({ note: (await provider.transcribe({ audio: voiced.audio, mime: voiced.mime, seconds: 3, lang: 'ko' })).text }));
    }
  }
  if (ok) await db.query('INSERT INTO checks (setup) VALUES ($1) ON CONFLICT DO NOTHING', [setup]);
  return ok;
}
