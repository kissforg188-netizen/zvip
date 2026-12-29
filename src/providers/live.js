import WebSocket from 'ws';

// Google Live Translate: sound goes in while someone speaks, the translated voice and both texts come back.
// Docs: https://ai.google.dev/gemini-api/docs/live-api/live-translate
// In: 16-bit mono PCM at 16 kHz. Out: the same at 24 kHz. One line translates one speaker into one language.
export function createLive({ key, models, url }, { log = console.log, readyMs = 8000, setup = {} } = {}) {
  let first = 0; // the model that worked last

  function connect(model, to, on) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${url}?key=${encodeURIComponent(key)}`);
      let ready = false;
      const late = setTimeout(() => { reject(new Error('no answer')); ws.terminate(); }, readyMs);
      ws.on('open', () => ws.send(JSON.stringify({ setup: { model: `models/${model}`, inputAudioTranscription: {}, outputAudioTranscription: {}, ...setup, generationConfig: {
        responseModalities: ['AUDIO'],
        translationConfig: { targetLanguageCode: to, echoTargetLanguage: false },
      } } })));
      ws.on('message', (raw) => {
        let m;
        try { m = JSON.parse(raw); } catch { return; }
        if (m.setupComplete) { ready = true; clearTimeout(late); resolve(ws); }
        const c = m.serverContent;
        if (c?.inputTranscription?.text) on.heard(c.inputTranscription.text);
        if (c?.outputTranscription?.text) on.said(c.outputTranscription.text);
        for (const p of c?.modelTurn?.parts ?? []) if (p.inlineData?.data) on.audio(Buffer.from(p.inlineData.data, 'base64'));
        if (m.goAway) ws.close(); // Google ends long connections; the next sound opens a new one
      });
      ws.on('error', (error) => { if (!ready) { clearTimeout(late); reject(error); } });
      ws.on('close', (code, reason) => {
        clearTimeout(late);
        if (ready) on.closed(ws, code, String(reason).slice(0, 200)); else reject(new Error(`${code} ${String(reason).slice(0, 200)}`));
      });
    });
  }

  return {
    name: 'google',
    get model() { return models[first]; },
    // `down` is called once when no model can be reached. After that the line is dead.
    open({ to, audio, heard, said, down }) {
      let ws = null, opening = null, closed = false, waiting = [], drops = [];
      const fail = () => { if (closed) return; closed = true; ws?.close(); down(); };
      const on = { audio, heard, said, closed: (old, code, reason) => {
        if (ws === old) ws = null;
        if (closed) return;
        log(`live: connection ended ${code} ${reason}`);
        drops = [...drops.filter((t) => t > Date.now() - 30_000), Date.now()];
        if (drops.length > 3) fail();
      } };
      const start = async () => {
        for (let i = 0; i < models.length; i++) {
          const n = (first + i) % models.length;
          try {
            const made = await connect(models[n], to, on);
            first = n;
            if (closed) return made.close();
            ws = made;
            for (const pcm of waiting) transmit(pcm);
            waiting = [];
            return;
          } catch (error) { log(`live: ${models[n]} to ${to} failed: ${error.message}`); }
          if (closed) return;
        }
        fail();
      };
      const transmit = (pcm) => ws.send(JSON.stringify({ realtimeInput: { audio: { data: pcm.toString('base64'), mimeType: 'audio/pcm;rate=16000' } } }));
      const ensure = () => { opening ??= start().finally(() => { opening = null; }); };
      ensure(); // before the first word, so nobody waits for it
      return {
        send(pcm) {
          if (closed) return;
          if (ws?.readyState === 1) return transmit(pcm);
          waiting.push(pcm); if (waiting.length > 60) waiting.shift();
          ensure();
        },
        close() { closed = true; ws?.close(); },
      };
    },
  };
}
