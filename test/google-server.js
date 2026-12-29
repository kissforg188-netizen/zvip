import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';

// Stands in for Google in calls. `answer(model, body, nth)` gives what was heard; `answer.mute` takes the voice away.
export async function fakeGoogle(answer) {
  const asked = [], voices = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    if (req.url.endsWith('/interactions')) {
      voices.push(JSON.parse(raw).generation_config.speech_config[0].voice);
      if (answer.mute) return res.writeHead(429).end('quota');
      res.writeHead(200);
      for (let i = 0; i < 3; i++) { // half a second of a tone in pieces that end in the middle of a sample
        const pcm = Buffer.alloc(8001);
        for (let n = 0; n < 4000; n++) pcm.writeInt16LE(Math.round(Math.sin(n / 8) * 6000), n * 2);
        res.write(`event: step.delta\ndata: ${JSON.stringify({ event_type: 'step.delta', delta: { type: 'audio', data: pcm.toString('base64') } })}\n\n`);
      }
      return res.end('event: done\ndata: [DONE]\n\n');
    }
    const model = /models\/(.+):/.exec(req.url)[1], body = JSON.parse(raw);
    asked.push({ model, body });
    const a = await answer(model, body, asked.length);
    res.writeHead(a.status ?? 200).end(a.status ? 'no' : JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(a) }] } }] }));
  });
  await new Promise((r) => server.listen(0, r));
  return { asked, voices, url: `http://localhost:${server.address().port}`, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

// Stands in for the two open lines of an interpreter. `script.hear(locale)` and `script.say(text)` give the words; null means silence.
export async function fakeLines(script) {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise((r) => wss.once('listening', r));
  const setups = [];
  wss.on('connection', (ws) => {
    let hearing, mine;
    const send = (serverContent) => ws.send(JSON.stringify({ serverContent }));
    ws.on('message', (raw) => {
      const { setup, realtimeInput: input } = JSON.parse(raw);
      if (setup) { setups.push(mine = setup); hearing = /transcribe/.test(setup.model); return ws.send('{"setupComplete":{}}'); }
      if (hearing && input.audioStreamEnd) { const text = script.hear(mine.inputAudioTranscription.languageCodes[0]); if (text) for (const part of text.match(/.{1,8}/gsu)) send({ inputTranscription: { text: part } }); }
      if (!hearing && input.text) {
        const text = script.say(input.text, ws);
        if (!text) return;
        if (mine.generationConfig.responseModalities[0] === 'TEXT') {
          if (script.voiceOnly) return ws.close(1007, 'cannot write');
          send({ modelTurn: { parts: [{ text }] } }); return send({ turnComplete: true });
        }
        const pcm = Buffer.alloc(24_000);
        for (let n = 0; n < 12_000; n++) pcm.writeInt16LE(Math.round(Math.sin(n / 8) * 6000), n * 2);
        send({ outputTranscription: { text } });
        send({ modelTurn: { parts: [{ inlineData: { data: pcm.toString('base64') } }] } });
        send({ turnComplete: true });
      }
    });
  });
  return { url: `ws://localhost:${wss.address().port}/`, setups, connections: wss.clients, close: () => { for (const c of wss.clients) c.terminate(); return new Promise((r) => wss.close(r)); } };
}
