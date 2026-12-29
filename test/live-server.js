import { WebSocketServer } from 'ws';

// Stands in for Google Live Translate: after each stretch of sound it sends both texts and a tone.
export async function fakeLive({ refuse = [] } = {}) {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise((r) => wss.once('listening', r));
  const setups = [];
  wss.on('connection', (ws) => {
    let to, loud = 0, quiet = 0;
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.setup) {
        setups.push(m.setup);
        if (refuse.some((x) => m.setup.model.includes(x))) return ws.close(1008, 'model not found');
        to = m.setup.generationConfig.translationConfig.targetLanguageCode;
        return ws.send(JSON.stringify({ setupComplete: {} }));
      }
      const pcm = Buffer.from(m.realtimeInput.audio.data, 'base64');
      let top = 0;
      for (let i = 0; i < pcm.length; i += 2) top = Math.max(top, Math.abs(pcm.readInt16LE(i)));
      if (top > 1500) { loud++; quiet = 0; } else quiet++;
      if (loud < 4 || quiet < 3) return;
      loud = 0;
      const say = (serverContent) => ws.send(JSON.stringify({ serverContent }));
      const [heard, said] = to === 'ko' ? ['สวัสดีครับ', '안녕하세요.'] : ['네, 안녕하세요', 'ค่ะ สวัสดีค่ะ'];
      say({ inputTranscription: { text: heard } });
      say({ outputTranscription: { text: said } });
      const tone = Buffer.alloc(4800);
      for (let i = 0; i < 2400; i++) tone.writeInt16LE(Math.round(Math.sin(i / 8) * 8000), i * 2);
      for (let n = 0; n < 8; n++) say({ modelTurn: { parts: [{ inlineData: { data: tone.toString('base64'), mimeType: 'audio/pcm;rate=24000' } }] } });
    });
  });
  return { url: `ws://localhost:${wss.address().port}/`, setups, connections: wss.clients, close: () => { for (const c of wss.clients) c.terminate(); return new Promise((r) => wss.close(r)); } };
}
