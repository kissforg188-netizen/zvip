import { createServer } from 'node:http';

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
