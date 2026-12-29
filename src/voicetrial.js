// Temporary: tries MaxPlus Seed Audio with a reference recording, once. The references are the
// ready-made synthetic voices, never a person's. Costs under 2 baht. Remove after the decision.
export function readWav(buffer) {
  let at = 12, rate = 24000, channels = 1;
  while (at + 8 <= buffer.length) {
    const id = buffer.toString('latin1', at, at + 4), size = buffer.readUInt32LE(at + 4), body = at + 8;
    if (id === 'fmt ') { channels = buffer.readUInt16LE(body + 2); rate = buffer.readUInt32LE(body + 4); }
    if (id === 'data') {
      const end = Math.min(buffer.length, body + size), samples = [];
      for (let i = body; i + 2 * channels <= end; i += 2 * channels) samples.push(buffer.readInt16LE(i) / 32768);
      return { rate, samples };
    }
    at = body + size + (size % 2);
  }
  throw new Error('not a wav');
}

// Median pitch in Hz of the voiced parts: enough to tell whether a voice follows its reference.
export function pitch({ rate, samples }) {
  const step = Math.max(1, Math.round(rate / 8000)), r = rate / step, x = samples.filter((_, i) => i % step === 0), found = [];
  for (let s = 0; s + 640 <= x.length; s += 400) {
    let power = 0;
    for (let i = 0; i < 320; i++) power += x[s + i] ** 2;
    if (power / 320 < 0.0004) continue;
    const scores = [];
    for (let lag = Math.floor(r / 350); lag <= Math.ceil(r / 70); lag++) {
      let sum = 0, other = 0;
      for (let i = 0; i < 320; i++) { sum += x[s + i] * x[s + i + lag]; other += x[s + i + lag] ** 2; }
      scores.push([lag, sum / Math.sqrt(power * other || 1)]);
    }
    const top = Math.max(...scores.map((v) => v[1]));
    if (top < 0.6) continue;
    const peak = scores.find(([, v], i) => v >= top * 0.92 && v >= (scores[i - 1]?.[1] ?? -1) && v >= (scores[i + 1]?.[1] ?? -1));
    if (peak) found.push(r / peak[0]);
  }
  return Math.round(found.sort((a, b) => a - b)[found.length >> 1] ?? 0);
}

export async function voiceTrial({ speechKey, baseUrl, voices, sttModel }, db) {
  const setup = 'voicetrial-2';
  if ((await db.query('SELECT 1 FROM checks WHERE setup=$1', [setup])).length) return;
  await db.query('INSERT INTO checks (setup) VALUES ($1) ON CONFLICT DO NOTHING', [setup]);
  const headers = { Authorization: `Bearer ${speechKey}` };
  const job = async (fields) => {
    const form = new FormData();
    for (const [name, value] of Object.entries({ channel_slug: 'speak', ...fields })) {
      value instanceof Blob ? form.set(name, value, value.type === 'audio/mpeg' ? 'speech.mp3' : 'speech.wav') : form.set(name, value);
    }
    const began = Date.now();
    const res = await fetch(`${baseUrl}/v1/speech/generations`, { method: 'POST', headers, body: form, signal: AbortSignal.timeout(120_000) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 300)}`);
    const task = JSON.parse(text);
    if (task.status !== 'completed') throw new Error(`${task.status} ${JSON.stringify(task.error ?? '').slice(0, 300)}`);
    return { task, ms: Date.now() - began };
  };
  const audio = async (task) => {
    const res = await fetch(`${baseUrl}/v1/speech/generations/${encodeURIComponent(task.id)}/content`, { headers, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`content ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  };
  const about = (bytes) => { try { const w = readWav(bytes); return `${(w.samples.length / w.rate).toFixed(1)} s, pitch ${pitch(w)} Hz`; } catch { return `${bytes.length} bytes, ${bytes.toString('hex', 0, 4)}`; } };
  const sample = { th: 'สวัสดีครับ วันนี้อากาศดีมาก ผมกำลังจะออกไปซื้อกาแฟแถวบ้าน แล้วค่อยกลับมาทำงานต่อครับ' };
  const say = { ko: '내일 오후 세 시에 만나요.', th: 'พรุ่งนี้เจอกันตอนบ่ายสามโมงนะ' };
  for (const gender of ['male', 'female']) {
    try {
      const made = await job({ model: 'gemini-tts', input: sample.th, voice: voices[gender], response_format: 'wav' });
      const reference = await audio(made.task);
      console.log(`voicetrial: reference ${gender} | ${about(reference)}`);
      for (const lang of ['ko', 'th']) {
        const out = await job({ model: 'seed-audio-1.5', input: say[lang], scenario: 'omni-dubbing', reference_audio: new Blob([reference], { type: 'audio/wav' }) });
        const bytes = await audio(out.task);
        console.log(`voicetrial: seed ${gender} ${lang} | ${out.ms} ms | ${about(bytes)}`);
        const heard = await job({ model: sttModel, language: lang, file: new Blob([bytes], { type: bytes.toString('latin1', 0, 4) === 'RIFF' ? 'audio/wav' : 'audio/mpeg' }) }).catch((e) => ({ task: { text: `FAILED ${e.message}` } }));
        console.log(`voicetrial: asked "${say[lang]}" heard "${heard.task.text}"`);
      }
    } catch (error) {
      console.log(`voicetrial: ${gender} FAILED ${error.message}`);
      break; // the same refusal would come again
    }
  }
  console.log('voicetrial: done');
}
