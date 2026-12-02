import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createParserClient } from '../src/server/parserClient.ts';
import { AppError } from '../src/server/security.ts';

test('private parser transport permits slow headers/body, bounds timeouts, preserves cancellation and safe service codes', async (t) => {
  const server = createServer(async (request, response) => {
    for await (const _part of request) { /* consume multipart/JSON before replying */ }
    if (request.url === '/parse/pdf') {
      await delay(1250);
      if (response.destroyed) return;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write('{"ok":');
      await delay(100);
      response.end('true}');
    } else if (request.url === '/resource') {
      response.writeHead(503, { 'content-type': 'application/json' });
      response.end('{"detail":"DOCLING_RESOURCE_PRESSURE"}');
    } else if (request.url === '/private-detail') {
      response.writeHead(503, { 'content-type': 'application/json' });
      response.end('{"detail":"https://secret:password@example.invalid?key=do-not-expose"}');
    } else {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"large":"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  const client = createParserClient(url, 'isolated-internal-test-token', 3000);
  const impatient = createParserClient(url, 'isolated-internal-test-token', 10);
  try {
    await t.test('transport deadline covers delayed headers and response body', async () => {
      assert.deepEqual(await client.request('/parse/pdf', {}, undefined, 4000), { ok: true });
      await assert.rejects(impatient.request('/parse/pdf', {}, undefined, 4000), (e: unknown) => e instanceof AppError && e.code === 'DOCLING_PARSE_TIMEOUT');
    });
    await t.test('outer deadline is classified instead of discarded', async () => {
      await assert.rejects(client.request('/parse/pdf', {}, undefined, 40), (e: unknown) => e instanceof AppError && e.code === 'DOCLING_PARSE_TIMEOUT');
    });
    await t.test('caller cancellation remains distinct', async () => {
      const controller = new AbortController();
      const operation = client.request('/parse/pdf', {}, controller.signal, 3000);
      controller.abort();
      await assert.rejects(operation, (e: unknown) => e instanceof AppError && e.code === 'OPERATION_CANCELLED');
    });
    await t.test('service code is retained without upstream secrets', async () => {
      await assert.rejects(client.request('/resource', {}), (e: unknown) => e instanceof AppError && e.code === 'DOCLING_RESOURCE_PRESSURE');
      await assert.rejects(client.request('/private-detail', {}), (e: unknown) => e instanceof AppError && e.code === 'VECTOR_STORE_UNAVAILABLE' && !e.message.includes('secret'));
    });
    await t.test('response size stays bounded', async () => {
      await assert.rejects(client.request('/large', {}, undefined, 1000, 10), (e: unknown) => e instanceof AppError && e.code === 'INTERNAL_RESPONSE_TOO_LARGE');
    });
  } finally {
    await Promise.all([client.close(), impatient.close()]);
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
