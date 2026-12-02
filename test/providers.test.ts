import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer as createHTTPServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { connect, createServer as createTCPServer } from 'node:net';
import type { Socket } from 'node:net';
import { test } from 'node:test';
import { chatGenerationParameters, discoverModels, embed, ProviderError, providerDefaults, streamChat } from '../src/server/providers.ts';
import type { Provider, ProviderKind } from '../src/shared/types.ts';

type Handler = (request: IncomingMessage, response: ServerResponse) => void | Promise<void>;
const proxyVariables = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy', 'LOREFERRY_ALLOW_PRIVATE_PROVIDERS'];
async function withEnvironment(values: Record<string, string | undefined>, action: () => Promise<void>) {
  const old = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await action();
  } finally {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}
async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
function json(response: ServerResponse, value: unknown, status = 200, headers: Record<string, string> = {}) {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(value));
}
function provider(baseUrl: string, kind: ProviderKind = 'openai'): Provider {
  return { id: 'test-provider', name: 'Local stub', kind, baseUrl, hasKey: true, models: [], createdAt: '', updatedAt: '' };
}
async function localServer(handler: Handler, action: (base: string) => Promise<void>) {
  const sockets = new Set<Socket>();
  const server = createHTTPServer((request, response) => {
    Promise.resolve(handler(request, response)).catch(error => {
      response.writeHead(500).end('stub failed');
      // Surface stub assertion failures to the test process rather than exposing them to the adapter.
      queueMicrotask(() => { throw error; });
    });
  });
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  try { await action(`http://127.0.0.1:${address.port}`); }
  finally {
    const closed = once(server, 'close');
    server.close();
    for (const socket of sockets) socket.destroy();
    await closed;
    // Confirm the temporary listening port has actually been released.
    const check = createTCPServer();
    check.listen(address.port, '127.0.0.1');
    await once(check, 'listening');
    await new Promise<void>(resolve => check.close(() => resolve()));
  }
}
const errorCode = (code: string) => (error: unknown) => error instanceof ProviderError && error.code === code;

test('standalone provider adapters', async t => {
  const isolated = Object.fromEntries(proxyVariables.map(key => [key, '']));
  isolated.LOREFERRY_ALLOW_PRIVATE_PROVIDERS = 'true';
  isolated.NO_PROXY = 'localhost,127.0.0.1,::1';
  await withEnvironment(isolated, async () => {
    await t.test('defaults retain official provenance and return independent copies', () => {
      const first = providerDefaults('qwen');
      assert.ok(first.models.some(model => model.id === 'text-embedding-v4' && model.kind === 'embedding'));
      assert.ok(first.models.every(model => model.source === 'official'));
      first.models[0].id = 'changed';
      assert.notEqual(providerDefaults('qwen').models[0].id, 'changed');
      assert.equal(providerDefaults('zhipu').baseUrl, 'https://open.bigmodel.cn/api/paas/v4');
    });

    await t.test('rejects invalid URL components, unsupported schemes and private targets by default', async () => {
      await withEnvironment({ LOREFERRY_ALLOW_PRIVATE_PROVIDERS: '' }, async () => {
        for (const base of ['http://127.0.0.1/v1', 'http://10.0.0.1/v1', 'http://[::1]/v1', 'http://[::ffff:127.0.0.1]/v1', 'http://2130706433/v1', 'http://localhost/v1']) {
          await assert.rejects(embed(provider(base), '', 'vector', ['test']), errorCode('PROVIDER_NETWORK_BLOCKED'));
        }
      });
      for (const base of ['ftp://example.com', 'https://user:password@example.com/v1', 'https://example.com/v1?x=1', 'https://example.com/v1#x', 'https://example.com/v1?', 'https://example.com/v1#']) {
        await assert.rejects(embed(provider(base), '', 'vector', ['test']), errorCode('PROVIDER_CONFIGURATION_INVALID'));
      }
      for (const base of ['http://169.254.169.254/v1', 'http://100.100.100.200/v1', 'http://metadata.google.internal/v1', 'http://[fd00:ec2::254]/v1']) {
        await assert.rejects(embed(provider(base), '', 'vector', ['test']), errorCode('PROVIDER_NETWORK_BLOCKED'));
      }
    });

    await t.test('vectors are mapped by authoritative output index and key stays server-side', async () => {
      await localServer(async (request, response) => {
        assert.equal(request.url, '/v1/embeddings');
        assert.equal(request.headers.authorization, 'Bearer test-only-key');
        const input = await body(request);
        assert.deepEqual(input.input, ['first', 'second']);
        assert.equal(input.dimensions, 3);
        json(response, { model: 'vector-a', data: [{ index: 1, embedding: [4, 5, 6] }, { index: 0, embedding: [1, 2, 3] }] });
      }, async base => {
        assert.deepEqual(await embed(provider(`${base}/v1`), 'test-only-key', 'vector-a', ['first', 'second'], 3),
          { vectors: [[1, 2, 3], [4, 5, 6]], dimensions: 3 });
      });
    });

    await t.test('DNS pinning preserves the original virtual Host for all provider protocols', async () => {
      const hosts: string[] = [];
      await localServer(async (request, response) => {
        hosts.push(request.headers.host!);
        const input = await body(request);
        json(response, request.url === '/api/embed'
          ? { model: input.model, embeddings: [[1, 2]] }
          : { model: input.model, data: [{ index: 0, embedding: [1, 2] }] });
      }, async base => {
        const original = base.replace('127.0.0.1', 'localhost');
        for (const kind of ['openai', 'qwen', 'zhipu', 'ollama'] as const) {
          const configured = provider(original + (kind === 'ollama' ? '' : '/v1'), kind);
          assert.equal((await embed(configured, '', 'vector', ['check'])).dimensions, 2);
        }
        assert.deepEqual(hosts, Array(4).fill(new URL(original).host));
      });
    });

    await t.test('Qwen batches respect exact model limits and preserve input ordering across batches', async () => {
      const sizes: number[] = [];
      await localServer(async (request, response) => {
        const input = await body(request);
        const rows = input.input as string[];
        sizes.push(rows.length);
        json(response, { model: input.model, data: rows.map((item, index) => ({ index, embedding: [Number(item) + 1, 2] })).reverse() });
      }, async base => {
        const result = await embed(provider(`${base}/compatible-mode/v1`, 'qwen'), '', 'qwen3.7-text-embedding', Array.from({ length: 21 }, (_, index) => String(index)));
        assert.deepEqual(sizes, [20, 1]);
        assert.equal(result.vectors[20][0], 21);
        sizes.length = 0;
        await embed(provider(`${base}/compatible-mode/v1`, 'qwen'), '', 'text-embedding-v4', Array.from({ length: 11 }, (_, index) => String(index)));
        assert.deepEqual(sizes, [10, 1]);
      });
    });

    await t.test('malformed embedding responses never enter the index', async () => {
      const responses = [
        { model: 'other-model', data: [{ index: 0, embedding: [1, 2] }] },
        { data: [{ index: 0, embedding: [1, 2] }] },
        { model: 'vector', data: [] },
        { model: 'vector', data: [{ index: 1, embedding: [1, 2] }] },
        { model: 'vector', data: [{ index: 0, embedding: [0, 0] }] },
        { model: 'vector', data: [{ index: 0, embedding: [1, null] }] },
        { model: 'vector', data: [{ index: 0, embedding: [1, 2] }] },
      ];
      await localServer((_request, response) => json(response, responses.shift()), async base => {
        await assert.rejects(embed(provider(base), '', 'vector', ['x']), errorCode('PROVIDER_MODEL_MISMATCH'));
        for (let index = 0; index < 5; index++) await assert.rejects(embed(provider(base), '', 'vector', ['x']), errorCode('PROVIDER_RESPONSE_INVALID'));
        await assert.rejects(embed(provider(base), '', 'vector', ['x'], 3), errorCode('EMBEDDING_DIMENSION_MISMATCH'));
      });
      await localServer((_request, response) => json(response, { model: 'vector', data: [{ index: 0, embedding: [1] }, { index: 0, embedding: [2] }] }), async base => {
        await assert.rejects(embed(provider(base), '', 'vector', ['x', 'y']), errorCode('PROVIDER_RESPONSE_INVALID'));
      });
    });

    await t.test('rate-limit retry is bounded, honors Retry-After, and never reveals upstream error body', async () => {
      let calls = 0;
      await localServer((_request, response) => {
        calls++;
        if (calls <= 2) json(response, { error: 'UPSTREAM_PRIVATE_SENTINEL' }, 429, { 'retry-after': '0' });
        else json(response, { model: 'vector', data: [{ index: 0, embedding: [1] }] });
      }, async base => {
        await embed(provider(base), '', 'vector', ['x']);
        assert.equal(calls, 3);
      });
      calls = 0;
      await localServer((_request, response) => { calls++; json(response, { error: 'UPSTREAM_PRIVATE_SENTINEL' }, 429, { 'retry-after': '0' }); }, async base => {
        await assert.rejects(embed(provider(base), '', 'vector', ['x']), error => {
          assert.ok(error instanceof ProviderError);
          assert.equal(error.code, 'PROVIDER_RATE_LIMITED');
          assert.ok(!String(error).includes('UPSTREAM_PRIVATE_SENTINEL'));
          return true;
        });
        assert.equal(calls, 3);
      });
      calls = 0;
      await localServer((_request, response) => { calls++; json(response, {}, 429, { 'retry-after': '120' }); }, async base => {
        await assert.rejects(embed(provider(base), '', 'vector', ['x']), errorCode('PROVIDER_RATE_LIMITED'));
        assert.equal(calls, 1);
      });
    });

    await t.test('Qwen discovery uses native TG/TR pagination and preserves exact capabilities', async () => {
      const calls: string[] = [];
      await localServer((request, response) => {
        const url = new URL(request.url!, 'http://stub');
        assert.equal(url.pathname, '/api/v1/models');
        const capability = url.searchParams.get('capabilities');
        const page = Number(url.searchParams.get('page_no'));
        calls.push(`${capability}:${page}`);
        if (capability === 'TG') {
          const rows = Array.from({ length: page === 1 ? 200 : 1 }, (_, index) => ({ model: `talk-${(page - 1) * 200 + index}`, capabilities: ['TG'], model_info: { context_window: 8192 } }));
          json(response, { success: true, output: { total: 201, models: rows } });
        } else {
          json(response, { output: { total: 4, models: [
            { model: 'text-embedding-v4', capabilities: ['TR'] },
            { model: 'new-vector', capabilities: ['TR'], dimensions: 512 },
            { model: 'text-rerank', capabilities: ['TR'] },
            { model: 'text-embedding-async-v2', capabilities: ['TR'] },
          ] } });
        }
      }, async base => {
        const result = await discoverModels(provider(`${base}/compatible-mode/v1`, 'qwen'), 'test-only-key');
        assert.deepEqual(calls, ['TG:1', 'TG:2', 'TR:1']);
        assert.equal(result.models.find(model => model.id === 'talk-200')?.contextWindow, 8192);
        assert.equal(result.models.find(model => model.id === 'new-vector')?.kind, 'embedding');
        assert.equal(result.models.find(model => model.id === 'text-embedding-v4')?.source, 'provider');
        assert.ok(!result.models.some(model => model.id === 'text-rerank' || model.id === 'text-embedding-async-v2'));
      });
    });

    await t.test('Zhipu discovers Flash variants from its live model endpoint and supplements embeddings', async () => {
      await localServer((request, response) => {
        assert.equal(request.method, 'GET');
        assert.equal(request.url, '/api/paas/v4/models');
        json(response, { object: 'list', data: ['glm-5.3', 'glm-5.3-flash', 'glm-5.3-flashx', 'glm-4.7-flash', 'glm-image', 'glm-ocr'].map(id => ({ id, object: 'model' })) });
      }, async base => {
        const configured = provider(`${base}/api/paas/v4`, 'zhipu');
        configured.models = [{ id: 'my-chat', kind: 'chat', source: 'manual' }];
        const result = await discoverModels(configured, 'fixture-key');
        for (const id of ['glm-5.3-flash', 'glm-5.3-flashx', 'glm-4.7-flash']) assert.ok(result.models.some(model => model.id === id && model.kind === 'chat' && model.source === 'provider'));
        for (const id of ['embedding-3', 'embedding-2']) assert.ok(result.models.some(model => model.id === id && model.kind === 'embedding' && model.source === 'official'));
        assert.ok(result.models.some(model => model.id === 'my-chat' && model.source === 'manual'));
        assert.ok(!result.models.some(model => model.id === 'glm-image' || model.id === 'glm-ocr'));
        assert.equal(result.warning, undefined);
        assert.match(result.notice!, /本次发现 4 个聊天模型/);
      });
    });

    await t.test('compatible model pagination recognizes model families without injecting unrelated OpenAI defaults', async () => {
      const calls: string[] = [];
      await localServer((request, response) => {
        calls.push(request.url!);
        if (request.url === '/v1/models') json(response, { data: [{ id: 'gpt-5.1-mini' }, { id: 'qwen3-embedding-8b' }], has_more: true, last_id: 'qwen3-embedding-8b' });
        else {
          assert.equal(request.url, '/v1/models?after=qwen3-embedding-8b');
          json(response, { data: [{ id: 'vendor/deepseek-r1' }, { id: 'gpt-image-1' }, { id: 'gpt-4o-mini-tts' }, { id: 'bge-reranker-v2-m3' }], has_more: false });
        }
      }, async base => {
        const result = await discoverModels(provider(`${base}/v1`), 'fixture-key');
        assert.equal(calls.length, 2);
        assert.ok(result.models.some(model => model.id === 'gpt-5.1-mini' && model.kind === 'chat'));
        assert.ok(result.models.some(model => model.id === 'vendor/deepseek-r1' && model.kind === 'chat'));
        assert.ok(result.models.some(model => model.id === 'qwen3-embedding-8b' && model.kind === 'embedding'));
        assert.ok(!result.models.some(model => ['gpt-image-1', 'gpt-4o-mini-tts', 'bge-reranker-v2-m3', 'gpt-4.1-mini', 'text-embedding-3-small'].includes(model.id)));
      });
    });

    await t.test('Ollama reads installed model capabilities instead of guessing from popular tags', async () => {
      const inspected: string[] = [];
      await localServer(async (request, response) => {
        if (request.url === '/api/tags') {
          assert.equal(request.method, 'GET');
          json(response, { models: [{ name: 'my-private-chat:latest' }, { name: 'my-private-vector:q8' }] });
        } else {
          assert.equal(request.url, '/api/show');
          const input = await body(request); inspected.push(String(input.model));
          if (input.model === 'my-private-chat:latest') json(response, { capabilities: ['completion', 'tools'], model_info: { 'llama.embedding_length': 4096 } });
          else json(response, { capabilities: ['embedding'], model_info: { 'bert.embedding_length': 768 } });
        }
      }, async base => {
        const result = await discoverModels(provider(base, 'ollama'), '');
        assert.equal(inspected.length, 2);
        assert.deepEqual(result.models.map(({ id, kind }) => ({ id, kind })), [{ id: 'my-private-chat:latest', kind: 'chat' }, { id: 'my-private-vector:q8', kind: 'embedding' }]);
        assert.equal(result.models[1].dimensions, 768);
        assert.ok(!result.models.some(model => model.id === 'nomic-embed-text' || model.id === 'bge-m3'));
      });
    });

    await t.test('Qwen retains successful TG discovery when TR fails and excludes multimodal embedding protocols', async () => {
      await localServer((request, response) => {
        const url = new URL(request.url!, 'http://fixture');
        if (url.searchParams.get('capabilities') === 'TG') json(response, { output: { models: [{ model: 'qwen-new-flash' }], total: 1 } });
        else json(response, {}, 503);
      }, async base => {
        const result = await discoverModels(provider(`${base}/compatible-mode/v1`, 'qwen'), '');
        assert.ok(result.models.some(model => model.id === 'qwen-new-flash' && model.source === 'provider'));
        assert.match(result.warning!, /向量模型目录/);
      });
      await localServer((request, response) => {
        const url = new URL(request.url!, 'http://fixture');
        json(response, { output: { models: url.searchParams.get('capabilities') === 'TR' ? [{ model: 'qwen-multimodal-embedding' }, { model: 'text-embedding-v4' }] : [], total: 2 } });
      }, async base => {
        const result = await discoverModels(provider(`${base}/compatible-mode/v1`, 'qwen'), '');
        assert.ok(!result.models.some(model => model.id === 'qwen-multimodal-embedding'));
        assert.ok(result.models.some(model => model.id === 'text-embedding-v4' && model.kind === 'embedding' && model.source === 'provider'));
      });
    });

    await t.test('quota and model capability failures are specific, bounded and never expose upstream messages', async () => {
      for (const [status, code, expected] of [[429, '1113', 'PROVIDER_QUOTA_EXHAUSTED'], [400, '1211', 'PROVIDER_MODEL_UNAVAILABLE'], [400, '1212', 'PROVIDER_CAPABILITY_UNSUPPORTED'], [429, '1315', 'PROVIDER_AUTH_FAILED']] as const) {
        let calls = 0;
        await localServer((_request, response) => { calls++; json(response, { error: { code, message: 'UPSTREAM_SECRET_SENTINEL' } }, status); }, async base => {
          await assert.rejects(embed(provider(base, 'zhipu'), '', 'embedding-3', ['check']), error => {
            assert.ok(error instanceof ProviderError);
            assert.equal(error.code, expected);
            assert.ok(!error.message.includes('UPSTREAM_SECRET_SENTINEL'));
            return true;
          });
          assert.equal(calls, 1);
        });
      }
    });

    await t.test('generic discovery requires exact metadata or known identity and retains manual choices', async () => {
      await localServer((_request, response) => json(response, { data: [
        { id: 'embedding-in-arbitrary-name' },
        { id: 'vector-a', type: 'embedding', dimensions: 3 },
        { id: 'talk-a', capabilities: { chat: { supported: true } } },
        { id: 'dual', supported_endpoint_types: ['embeddings', 'chat/completions'] },
        { id: 'text-embedding-3-small' },
      ] }), async base => {
        const configured = provider(base);
        configured.models = [{ id: 'vector-a', kind: 'embedding', source: 'manual', dimensions: 5 }];
        const result = await discoverModels(configured, '');
        assert.ok(!result.models.some(model => model.id === 'embedding-in-arbitrary-name'));
        assert.match(result.warning!, /未自动分类/);
        assert.equal(result.models.find(model => model.id === 'vector-a')?.source, 'manual');
        assert.equal(result.models.find(model => model.id === 'vector-a')?.dimensions, 5);
        assert.equal(result.models.filter(model => model.id === 'dual').length, 2);
      });
    });

    await t.test('failed model-list requests retain candidates and never call inference', async () => {
      let requests = 0;
      await localServer((_request, response) => { requests++; json(response, { error: 'private' }, 404); }, async base => {
        const configured = provider(base);
        configured.models = [{ id: 'my-model', kind: 'chat', source: 'manual' }];
        const generic = await discoverModels(configured, '');
        assert.ok(generic.models.some(model => model.id === 'my-model' && model.source === 'manual'));
        assert.ok(generic.warning);
        assert.equal(requests, 1);
        const zhipu = await discoverModels(provider(base, 'zhipu'), '');
        assert.equal(requests, 2);
        assert.ok(zhipu.models.some(model => model.id === 'embedding-3' && model.source === 'official'));
        assert.match(zhipu.warning!, /官方候选/);
        await assert.rejects(embed(provider(base, 'zhipu'), '', 'embedding-3', ['x'], 768), errorCode('PROVIDER_CONFIGURATION_INVALID'));
      });
    });

    await t.test('only documented official GLM 5.3 models use lightweight reasoning for retrieval tasks', () => {
      const official = provider('https://open.bigmodel.cn/api/paas/v4/', 'zhipu');
      for (const model of ['glm-5.3', 'glm-5.3-flash', 'glm-5.3-flashx', 'glm-5.3-flashx-legal']) {
        assert.deepEqual(chatGenerationParameters(official, model), {}, 'Unspecified-purpose calls retain provider defaults');
        for (const purpose of ['category-routing', 'knowledge-answer'] as const)
          assert.deepEqual(chatGenerationParameters(official, model, { purpose }), { reasoning_effort: 'low' });
      }
      for (const model of ['glm-5.2', 'glm-4.7', 'glm-5.3-custom', 'my-reasoning-model'])
        assert.deepEqual(chatGenerationParameters(official, model, { purpose: 'category-routing' }), {});
      for (const base of ['https://gateway.example/api/paas/v4', 'https://open.bigmodel.cn.example/api/paas/v4',
        'http://open.bigmodel.cn/api/paas/v4', 'https://open.bigmodel.cn:8443/api/paas/v4', 'https://open.bigmodel.cn/custom/v1'])
        assert.deepEqual(chatGenerationParameters(provider(base, 'zhipu'), 'glm-5.3-flash', { purpose: 'knowledge-answer' }), {});
      for (const kind of ['openai', 'qwen', 'ollama'] as const)
        assert.deepEqual(chatGenerationParameters({ ...official, kind }, 'glm-5.3-flash', { purpose: 'category-routing' }), {});
    });

    await t.test('retrieval task options do not leak vendor parameters to compatible gateway request bodies', async () => {
      const requests: Record<string, unknown>[] = [];
      await localServer(async (request, response) => {
        const input = await body(request);
        requests.push(input);
        assert.equal(input.stream, true);
        assert.equal(input.thinking, undefined);
        assert.equal(input.reasoning_effort, undefined);
        assert.equal(input.purpose, undefined);
        if (request.url === '/api/chat') {
          response.writeHead(200, { 'content-type': 'application/x-ndjson' });
          response.end(JSON.stringify({ model: input.model, message: { content: 'OK' }, done: true }));
        } else {
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          response.end(`data: ${JSON.stringify({ model: input.model, choices: [{ index: 0, delta: { reasoning_content: 'PRIVATE_REASONING_SENTINEL' } }] })}\n\n` +
            `data: ${JSON.stringify({ model: input.model, choices: [{ index: 0, delta: { content: 'OK' } }] })}\n\ndata: [DONE]\n\n`);
        }
      }, async base => {
        for (const kind of ['openai', 'qwen', 'zhipu', 'ollama'] as const) {
          let text = '';
          await streamChat(provider(base, kind), '', 'glm-5.3-flash', [{ role: 'user', content: 'hello' }],
            delta => { text += delta; }, undefined, { purpose: 'knowledge-answer' });
          assert.equal(text, 'OK', 'Private reasoning is never included in answer deltas');
        }
      });
      assert.equal(requests.length, 4);
    });

    await t.test('OpenAI SSE handles split UTF-8, CRLF, comments and only choice zero', async () => {
      await localServer((_request, response) => {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        const content = ': keepalive\r\n\r\ndata: ' + JSON.stringify({ model: 'gpt-4o-mini-2024-07-18', choices: [{ index: 0, delta: { content: '你好' } }, { index: 1, delta: { content: 'ignore' } }] }) + '\r\n\r\n' +
          'data: ' + JSON.stringify({ model: 'gpt-4o-mini-2024-07-18', choices: [{ index: 0, delta: { content: '，世界' } }] }) + '\n\n' + 'data: [DONE]\n\n';
        const bytes = Buffer.from(content);
        for (let offset = 0; offset < bytes.length; offset += 7) response.write(bytes.subarray(offset, offset + 7));
        response.end();
      }, async base => {
        let text = '';
        await streamChat(provider(base), '', 'gpt-4o-mini', [{ role: 'user', content: 'hello' }], delta => { text += delta; });
        assert.equal(text, '你好，世界');
      });
    });

    await t.test('new OpenAI chat aliases accept only their own dated snapshots', async () => {
      await localServer(async (request, response) => {
        const input = await body(request);
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(`data: ${JSON.stringify({ model: `${input.model}-2026-10-01`, choices: [{ index: 0, delta: { content: 'OK' } }] })}\n\ndata: [DONE]\n\n`);
      }, async base => {
        let text = '';
        await streamChat(provider(base), '', 'gpt-5.1-mini', [{ role: 'user', content: 'x' }], delta => { text += delta; });
        assert.equal(text, 'OK');
        await assert.rejects(streamChat(provider(base), '', 'gpt-5.1-mini-2026-09-01', [{ role: 'user', content: 'x' }], () => {}), errorCode('PROVIDER_MODEL_MISMATCH'));
      });
    });

    await t.test('incomplete, wrong-model and embedded-error streams fail safely', async () => {
      for (const [value, expected] of [
        [{ model: 'talk', choices: [{ delta: { content: 'partial' } }] }, 'PROVIDER_STREAM_INCOMPLETE'],
        [{ model: 'wrong', choices: [{ delta: { content: 'bad' } }] }, 'PROVIDER_MODEL_MISMATCH'],
        [{ error: { message: 'UPSTREAM_PRIVATE_SENTINEL' } }, 'PROVIDER_STREAM_FAILED'],
      ] as const) {
        await localServer((_request, response) => {
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          response.end(`data: ${JSON.stringify(value)}\n\n`);
        }, async base => {
          await assert.rejects(streamChat(provider(base), '', 'talk', [{ role: 'user', content: 'x' }], () => {}), errorCode(expected));
        });
      }
    });

    await t.test('Ollama embed and NDJSON chat use native endpoints and support implicit latest tag', async () => {
      await localServer(async (request, response) => {
        const input = await body(request);
        if (request.url === '/api/embed') {
          assert.equal(input.truncate, false);
          json(response, { model: 'local-vector:latest', embeddings: [[1, 2], [3, 4]] });
        } else {
          assert.equal(request.url, '/api/chat');
          assert.equal(input.stream, true);
          response.writeHead(200, { 'content-type': 'application/x-ndjson' });
          response.end(JSON.stringify({ model: 'local-chat:latest', message: { content: 'hi' }, done: false }) + '\n' +
            JSON.stringify({ model: 'local-chat:latest', message: { content: '!' }, done: true }));
        }
      }, async base => {
        const configured = provider(base, 'ollama');
        assert.deepEqual((await embed(configured, '', 'local-vector', ['x', 'y'])).vectors, [[1, 2], [3, 4]]);
        let text = '';
        await streamChat(configured, '', 'local-chat', [{ role: 'user', content: 'x' }], delta => { text += delta; });
        assert.equal(text, 'hi!');
      });
    });

    await t.test('cancellation closes requests; redirects are never followed', async () => {
      await localServer((_request, response) => {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.flushHeaders();
      }, async base => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 25);
        try { await assert.rejects(streamChat(provider(base), '', 'talk', [{ role: 'user', content: 'x' }], () => {}, controller.signal), errorCode('PROVIDER_ABORTED')); }
        finally { clearTimeout(timer); }
      });
      let calls = 0;
      await localServer((_request, response) => { calls++; response.writeHead(302, { location: '/other' }).end(); }, async base => {
        await assert.rejects(embed(provider(base), '', 'vector', ['x']), errorCode('PROVIDER_REDIRECT_BLOCKED'));
        assert.equal(calls, 1);
      });
    });

    await t.test('oversized JSON is rejected before body buffering', async () => {
      await localServer((_request, response) => {
        response.writeHead(200, { 'content-type': 'application/json', 'content-length': String(17 * 1024 * 1024) });
        response.write('{}');
      }, async base => {
        await assert.rejects(embed(provider(base), '', 'vector', ['x']), errorCode('PROVIDER_RESPONSE_TOO_LARGE'));
      });
    });

    await t.test('existing proxy and NO_PROXY settings are honored without global dispatcher changes', async () => {
      let proxyCalls = 0;
      const upstreamSockets = new Set<Socket>();
      const proxy = createHTTPServer();
      proxy.on('connect', (request, socket, head) => {
        proxyCalls++;
        const target = new URL(`http://${request.url}`);
        assert.equal(target.hostname, '127.0.0.1');
        const upstream = connect(Number(target.port), target.hostname);
        upstreamSockets.add(upstream);
        upstream.once('close', () => upstreamSockets.delete(upstream));
        upstream.once('connect', () => {
          socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head.length) upstream.write(head);
          socket.pipe(upstream);
          upstream.pipe(socket);
        });
        upstream.on('error', () => socket.destroy());
        socket.on('error', () => upstream.destroy());
        socket.once('close', () => upstream.destroy());
      });
      const proxySockets = new Set<Socket>();
      proxy.on('connection', socket => { proxySockets.add(socket); socket.once('close', () => proxySockets.delete(socket)); });
      proxy.listen(0, '127.0.0.1');
      await once(proxy, 'listening');
      const proxyAddress = proxy.address();
      assert.ok(proxyAddress && typeof proxyAddress !== 'string');
      try {
        const seenHosts: string[] = [];
        await localServer((request, response) => { seenHosts.push(request.headers.host!); json(response, { model: 'vector', data: [{ index: 0, embedding: [1] }] }); }, async base => {
          const proxyURL = `http://127.0.0.1:${proxyAddress.port}`;
          await withEnvironment({ HTTP_PROXY: proxyURL, http_proxy: '', NO_PROXY: '', no_proxy: '' }, async () => {
            await embed(provider(base.replace('127.0.0.1', 'localhost')), '', 'vector', ['x']);
            assert.equal(proxyCalls, 1);
            assert.equal(seenHosts[0], new URL(base.replace('127.0.0.1', 'localhost')).host);
          });
          await withEnvironment({ ALL_PROXY: proxyURL, all_proxy: '', NO_PROXY: '127.0.0.0/8' }, async () => {
            await embed(provider(base), '', 'vector', ['x']);
            assert.equal(proxyCalls, 1);
          });
          await withEnvironment({ ALL_PROXY: proxyURL, all_proxy: '', NO_PROXY: '', no_proxy: '' }, async () => {
            await embed(provider(base), '', 'vector', ['x']);
            assert.equal(proxyCalls, 2);
          });
        });
      } finally {
        const closed = once(proxy, 'close');
        proxy.close();
        for (const socket of [...proxySockets, ...upstreamSockets]) socket.destroy();
        await closed;
        const check = createTCPServer();
        check.listen(proxyAddress.port, '127.0.0.1');
        await once(check, 'listening');
        await new Promise<void>(resolve => check.close(() => resolve()));
      }
    });
  });
});
