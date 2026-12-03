// Offline showcase adapter. Deterministic token counts exercise the model protocol
// without sending demonstration documents to an external service.
import http from 'node:http';
import { createHash } from 'node:crypto';

function vector(text) {
  const values = Array(64).fill(0);
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || ['']) {
    const bucket =
      createHash('sha256').update(word).digest()[0] % values.length;
    values[bucket]++;
  }
  return values;
}

http
  .createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 4 * 1024 * 1024) {
          res.writeHead(413).end();
          return;
        }
        chunks.push(chunk);
      }
      const input = JSON.parse(Buffer.concat(chunks));
      if (req.url === '/v1/embeddings') {
        const data = input.input.map((text, index) => ({
          index,
          embedding: vector(text),
        }));
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ model: input.model, data }));
        return;
      }
      if (req.url === '/v1/chat/completions') {
        let content = 'OK';
        try {
          const catalog = JSON.parse(input.messages.at(-1).content);
          content = JSON.stringify(Array.isArray(catalog.passages)
            ? catalog.passages.map(({ index }) => index)
            : { categoryIds: catalog.candidates.map(({ id }) => id).slice(0, 10) });
        } catch {
          /* A connection test sends a plain text prompt. */
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          'data: ' +
            JSON.stringify({
              model: input.model,
              choices: [{ index: 0, delta: { content } }],
            }) +
            '\n\n',
        );
        res.end('data: [DONE]\n\n');
        return;
      }
      res.writeHead(404).end();
    } catch {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  })
  .listen(8080, '0.0.0.0');
