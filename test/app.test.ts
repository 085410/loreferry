import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import type { Server } from 'node:http';
import { createServer as createTCPServer } from 'node:net';
import type { Socket } from 'node:net';
import { randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test, { after } from 'node:test';
import { Agent, FormData, Headers as HttpHeaders, Response as HttpResponse, fetch } from 'undici';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Evidence, KnowledgeBase, KnowledgeDocument, ModelEntry, Provider, SearchResponse } from '../src/shared/types.ts';
import { cleanupTestVectorSpaces } from './support/vectorCleanup.ts';
import { simpleDigitalPdf } from './support/pdfFixtures.ts';
import type { EvidencePdfPreview, EvidencePreview } from '../src/shared/preview.ts';

const avatar = `data:image/png;base64,${(await readFile(new URL('../client/public/favicon-32x32.png', import.meta.url))).toString('base64')}`;
const suffix = randomUUID().replace(/-/g, '');
const environment = {
  MONGO_DATABASE: `loreferry_test_app_${suffix}`,
  LEXICAL_INDEX_PREFIX: `loreferry_test_app_${suffix}`,
  DATA_DIRECTORY: path.resolve(`data/test-app-${suffix}`),
  LOREFERRY_ALLOW_PRIVATE_PROVIDERS: 'true',
};
const previous = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
Object.assign(process.env, environment);
after(() => { for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
const { createApp } = await import('../src/server/app.ts');
const { config } = await import('../src/server/config.ts');
const { collections, connectDatabase, database, mongo } = await import('../src/server/db.ts');

test('HTTP application and remote MCP share scoped documentary retrieval', {
  skip: process.env.LOREFERRY_INTEGRATION_TESTS !== 'true', timeout: 120_000,
}, async t => {
  const originalMongo = new URL(config.mongoUrl);
  assert.equal(originalMongo.hostname, '127.0.0.1');
  assert.equal(originalMongo.port, '27029');
  assert.equal(config.databaseName, environment.MONGO_DATABASE);
  assert.equal(config.lexicalPrefix, environment.LEXICAL_INDEX_PREFIX);
  const dispatcher = new Agent({ connections: 4 });
  const servers: Array<{ server: Server; sockets: Set<Socket>; port: number }> = [];
  let instance: Awaited<ReturnType<typeof createApp>> | undefined;
  let mcpClient: Client | undefined;
  const ownedDocuments = new Map<string, Set<string>>();
  const password = 'test-app-password';
  const key = 'app-test-only-key';
  let base = '';
  let cookieA = '';
  let cookieB = '';
  let ownerA = '';
  let ownerB = '';
  let providerA: Provider;
  let providerB: Provider;
  let kbA: KnowledgeBase;
  let kbB: KnowledgeBase;
  let air = '';
  let child = '';
  let water = '';
  let airDoc: KnowledgeDocument;
  let tableDoc: KnowledgeDocument;
  let waterDoc: KnowledgeDocument;
  let foreignDoc: KnowledgeDocument;
  let airToken = '';
  let airTokenId = '';
  let waterToken = '';
  let tableEvidence: Evidence;
  let waterEvidence: Evidence;
  let chatRequests = 0;
  let routingRequests = 0;
  let evidenceChecks = 0;
  let embeddingRequests = 0;
  let failQueryEmbeddings = false;
  const answerInputs: Array<{ role: string; content: string }[]> = [];
  let nextRoutingOutput: string | null = null;
  const routingReplies: string[] = [];
  let holdRouting = false;
  let onRoutingStarted: (() => void) | undefined;
  let onRoutingClosed: (() => void) | undefined;
  const routingInputs: Array<{ query: string; candidates: Array<{ id: string; name: string; knowledgeBaseId: string; routingTags: unknown }>;
    unclassifiedDirectories?: Array<{ knowledgeBaseId: string; knowledgeBaseName: string; knowledgeBaseDescription: string; name: string; automatic: boolean; documentCount: number }> }> = [];

  async function listen(server: Server): Promise<string> {
    const sockets = new Set<Socket>();
    server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    servers.push({ server, sockets, port: address.port });
    return `http://127.0.0.1:${address.port}`;
  }
  async function call(route: string, options: { method?: string; value?: unknown; form?: FormData; cookie?: string; token?: string; origin?: string; headers?: Record<string, string> } = {}) {
    const method = options.method ?? (options.value !== undefined || options.form ? 'POST' : 'GET');
    const headers = { ...(options.value === undefined ? {} : { 'content-type': 'application/json' }),
        ...(options.cookie ? { cookie: options.cookie } : {}), ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        ...(options.origin ? { origin: options.origin } : {}), ...options.headers };
    // Fetch intentionally overrides Host, so use a real HTTP request when
    // exercising DNS rebinding and reverse-proxy authority validation.
    const response = options.headers?.host ? await new Promise<HttpResponse>((resolve, reject) => {
      assert.equal(options.form, undefined);
      const request = httpRequest(new URL(`${base}${route}`), { method, headers }, incoming => {
        const chunks: Buffer[] = [];
        incoming.on('data', chunk => chunks.push(Buffer.from(chunk)));
        incoming.once('error', reject);
        incoming.once('end', () => {
          const responseHeaders = new HttpHeaders();
          for (const [name, value] of Object.entries(incoming.headers)) {
            for (const entry of Array.isArray(value) ? value : value === undefined ? [] : [value]) responseHeaders.append(name, entry);
          }
          resolve(new HttpResponse(Buffer.concat(chunks), { status: incoming.statusCode, headers: responseHeaders }));
        });
      });
      request.once('error', reject);
      request.end(options.value === undefined ? undefined : JSON.stringify(options.value));
    }) : await fetch(`${base}${route}`, {
      method, dispatcher, headers, body: options.form ?? (options.value === undefined ? undefined : JSON.stringify(options.value)),
    });
    const text = await response.text();
    const data = text && response.headers.get('content-type')?.includes('application/json') ? JSON.parse(text) : text;
    return { response, data, text };
  }
  async function ready(id: string, ownerId: string, oldRevision?: string): Promise<KnowledgeDocument> {
    const end = Date.now() + 30_000;
    while (Date.now() < end) {
      const record = await collections.documents.findOne({ _id: id, ownerId });
      if (record?.status === 'error') assert.fail(`Document indexing failed: ${record.error}`);
      if (record?.status === 'ready' && !record.indexingRunId && (!oldRevision || record.revision !== oldRevision)) {
        const { _id, filePath: _file, artifactPath: _artifact, ownerId: _owner, indexingRunId: _run, ...rest } = record;
        return { id: _id, ...rest };
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail('Document did not finish indexing within the bounded timeout');
  }
  async function upload(ownerId: string, cookie: string, kb: string, categoryId: string | null, filename: string, text: string): Promise<KnowledgeDocument> {
    const form = new FormData();
    form.append('files', new Blob([text], { type: 'text/markdown' }), filename);
    if (categoryId) form.append('categoryId', categoryId);
    const result = await call(`/api/knowledge-bases/${kb}/documents`, { cookie, form });
    assert.equal(result.response.status, 202, result.text);
    const document = result.data[0] as KnowledgeDocument;
    if (!ownedDocuments.has(ownerId)) ownedDocuments.set(ownerId, new Set());
    ownedDocuments.get(ownerId)!.add(document.id);
    return ready(document.id, ownerId);
  }
  function structured(value: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
    assert.notEqual(value.isError, true, JSON.stringify(value));
    if (value.structuredContent) return value.structuredContent as Record<string, unknown>;
    const content = value.content;
    assert.ok(Array.isArray(content));
    const text = content.find(item => item.type === 'text');
    assert.ok(text && typeof text.text === 'string');
    return JSON.parse(text.text);
  }
  try {
    await connectDatabase();
    const stubBase = await listen(createServer(async (request, response) => {
      try {
        assert.equal(request.headers.authorization, `Bearer ${key}`);
        if (request.method === 'GET' && request.url === '/v1/models') {
          response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [
            { id: 'fixture-chat', type: 'chat', context_window: 32768 },
            { id: 'fixture-vector', type: 'embedding', dimensions: 3 },
            { id: 'fixture-vector-alt', type: 'embedding', dimensions: 3 },
          ] }));
          return;
        }
        const parts: Buffer[] = [];
        for await (const part of request) parts.push(Buffer.from(part));
        const input = JSON.parse(Buffer.concat(parts).toString('utf8'));
        if (request.url === '/v1/embeddings') {
          embeddingRequests++;
          const texts = input.input as string[];
          if (failQueryEmbeddings) {
            response.writeHead(503, { 'content-type': 'application/json' }).end('{"error":"temporary query embedding failure"}');
            return;
          }
          response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ model: input.model,
            data: texts.map((text, index) => ({ index, embedding: text.includes('水处理') ? [0, 1, 0] : [1, 0, 0] })).reverse() }));
          return;
        }
        assert.equal(request.url, '/v1/chat/completions');
        assert.equal(input.model, 'fixture-chat');
        assert.equal(input.stream, true);
        assert.ok(input.messages.every((message: { content: unknown }) => typeof message.content === 'string'), 'Preview images must never become model content blocks');
        assert.doesNotMatch(JSON.stringify(input), /"(?:image_url|input_image|imageBase64|sourceLocations)"|data:image\/|\/preview(?:\/pdf)?/, 'UI preview payloads must not be sent to providers');
        const prompt = input.messages.at(-1).content as string;
        const data = prompt.startsWith('{') ? JSON.parse(prompt) : {};
        if (Array.isArray(data.passages)) {
          evidenceChecks++;
          const indices = /unrelated sentinel/i.test(data.query) ? [] : data.passages.map((passage: { index: number }) => passage.index);
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          response.write(`data: ${JSON.stringify({ model: input.model, choices: [{ delta: { content: JSON.stringify(indices) } }] })}\n\n`);
          response.end('data: [DONE]\n\n');
          return;
        }
        if (input.messages.some((message: { role: string; content: string }) => message.role === 'system' && message.content.includes('分类路由器'))) {
          routingRequests++;
          const catalog = JSON.parse(input.messages.at(-1).content) as (typeof routingInputs)[number];
          routingInputs.push(catalog);
          if (holdRouting) {
            response.once('close', () => onRoutingClosed?.());
            onRoutingStarted?.();
            return;
          }
          const ids = catalog.candidates.filter(candidate => /水处理|废水/.test(catalog.query) ? candidate.name.includes('水处理') : !candidate.name.includes('水处理')).slice(0, 10).map(candidate => candidate.id);
          const output = routingReplies.shift() ?? nextRoutingOutput ?? JSON.stringify({ categoryIds: ids });
          nextRoutingOutput = null;
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          response.write(`data: ${JSON.stringify({ model: input.model, choices: [{ index: 0, delta: { content: output } }] })}\n\n`);
          response.end('data: [DONE]\n\n');
          return;
        }
        assert.ok(input.messages.some((message: { role: string; content: string }) => message.role === 'system' && message.content.includes('<knowledge_evidence>') && message.content.includes('75')));
        answerInputs.push(input.messages);
        chatRequests++;
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        const answer = /\p{Script=Han}/u.test(input.messages.at(-1).content)
          ? ['根据知识库，', 'PM2.5 日平均限值为 75 μg/m³。', '[监测指标.md]']
          : ['According to the evidence, ', 'the PM2.5 daily average limit is 75 μg/m³.', '[监测指标.md]'];
        for (const content of answer) {
          response.write(`data: ${JSON.stringify({ model: input.model, choices: [{ index: 0, delta: { content } }] })}\n\n`);
        }
        response.end('data: [DONE]\n\n');
      } catch {
        response.writeHead(500).end();
      }
    }));
    instance = await createApp(collections);
    base = await listen(createServer(instance.app));

    await t.test('two accounts configure owned provider connections and required independent model defaults', async () => {
      const registeredA = await call('/api/auth/register', { value: { email: `app-a-${suffix}@example.test`, name: 'Account A', password } });
      const registeredB = await call('/api/auth/register', { value: { email: `app-b-${suffix}@example.test`, name: 'Account B', password } });
      assert.equal(registeredA.response.status, 201, registeredA.text);
      assert.equal(registeredB.response.status, 201, registeredB.text);
      cookieA = registeredA.response.headers.get('set-cookie')!.split(';')[0];
      cookieB = registeredB.response.headers.get('set-cookie')!.split(';')[0];
      ownerA = registeredA.data.user.id;
      ownerB = registeredB.data.user.id;
      const models: ModelEntry[] = [
        { id: 'fixture-chat', kind: 'chat', source: 'manual', contextWindow: 32768 },
        { id: 'fixture-vector', kind: 'embedding', source: 'manual', dimensions: 3 },
        { id: 'fixture-vector-alt', kind: 'embedding', source: 'manual', dimensions: 3 },
      ];
      for (const [cookie, owner] of [[cookieA, 'a'], [cookieB, 'b']]) {
        const result = await call('/api/providers', { cookie, value: { name: `Fixture ${owner}`, kind: 'openai', baseUrl: `${stubBase}/v1`, apiKey: key, models } });
        assert.equal(result.response.status, 201, result.text);
        assert.equal(result.data.hasKey, true);
        assert.ok(!result.text.includes(key));
        assert.ok(!result.text.includes('keyEncrypted'));
        if (owner === 'a') providerA = result.data; else providerB = result.data;
      }
      assert.equal((await call('/api/providers', { cookie: cookieA })).data.length, 1);
      assert.equal((await call(`/api/providers/${providerA.id}`, { method: 'PUT', cookie: cookieB, value: { name: 'Wrong owner' } })).response.status, 404);
      const chatModel = { providerId: providerA.id, modelId: 'fixture-chat' };
      const embeddingModel = { providerId: providerA.id, modelId: 'fixture-vector' };
      assert.equal((await call('/api/settings', { method: 'PUT', cookie: cookieA, value: { chatModel } })).response.status, 400);
      assert.equal((await call('/api/settings', { method: 'PUT', cookie: cookieB, value: { chatModel, embeddingModel } })).response.status, 404);
      for (const [cookie, configured] of [[cookieA, providerA], [cookieB, providerB]] as const) {
        const result = await call('/api/settings', { method: 'PUT', cookie, value: { chatModel: { providerId: configured.id, modelId: 'fixture-chat' }, embeddingModel: { providerId: configured.id, modelId: 'fixture-vector' } } });
        assert.equal(result.response.status, 200, result.text);
        assert.equal(result.data.ready, true);
      }
      const discovered = await call(`/api/providers/${providerA.id}/discover`, { value: {}, cookie: cookieA });
      assert.equal(discovered.response.status, 200, discovered.text);
      assert.ok(discovered.data.notice);
      assert.equal(discovered.data.warning, undefined);
      assert.ok(!discovered.text.includes(key));
      assert.equal((await call('/api/providers', { cookie: cookieA, origin: 'https://hostile.example' })).response.status, 403);
    });

    await t.test('HTTP upload, category hierarchy and retrieval keep owner and category scope before recall', async () => {
      const createdA = await call('/api/knowledge-bases', { cookie: cookieA, value: { name: 'A 企业资料', avatar, enhancedParsing: false } });
      const createdB = await call('/api/knowledge-bases', { cookie: cookieB, value: { name: 'B 私密资料', enhancedParsing: false } });
      assert.equal(createdA.response.status, 201, createdA.text);
      assert.equal(createdB.response.status, 201, createdB.text);
      kbA = createdA.data;
      kbB = createdB.data;
      const addCategory = async (name: string, parentId: string | null = null) => {
        const result = await call(`/api/knowledge-bases/${kbA.id}/categories`, { cookie: cookieA, value: { name, parentId, routingTags: { useCase: `${name}相关资料的监测、许可与指标查询`, exampleQuestions: [`${name}有哪些监测指标？`, `${name}监测频次如何规定？`, `${name}资料有哪些适用条件？`] } } });
        assert.equal(result.response.status, 201, result.text);
        return result.data.id as string;
      };
      air = await addCategory('大气');
      child = await addCategory('监测指标', air);
      water = await addCategory('水处理');
      airDoc = await upload(ownerA, cookieA, kbA.id, air, '大气企业.md', '# 大气企业\n\n废气监测频次为每季度一次。');
      tableDoc = await upload(ownerA, cookieA, kbA.id, child, '监测指标.md', '# 大气监测\n\n| 污染物 | 日平均 | 年平均 |\n| --- | --- | --- |\n| PM2.5 | 75 | 35 |\n\n单位为 μg/m³。');
      waterDoc = await upload(ownerA, cookieA, kbA.id, water, '水处理.md', '# 水处理\n\nWATER_PRIVATE_SENTINEL 废水每月监测一次。');
      const foreignCategory = await call(`/api/knowledge-bases/${kbB.id}/categories`, { cookie: cookieB, value: { name: '私密资料', routingTags: { useCase: '私密', exampleQuestions: ['问题一？', '问题二？', '问题三？'] } } });
      foreignDoc = await upload(ownerB, cookieB, kbB.id, foreignCategory.data.id, 'B私密文件.md', '# 大气\n\nOWNER_B_PRIVATE_SENTINEL。');
      assert.equal((await call(`/api/knowledge-bases/${kbA.id}/documents`, { cookie: cookieB })).response.status, 404);
      assert.equal((await call(`/api/documents/${tableDoc.id}/file`, { cookie: cookieB })).response.status, 404);
      const original = await call(`/api/documents/${tableDoc.id}/file`, { cookie: cookieA });
      assert.equal(original.response.status, 200);
      assert.match(original.text, /75/);
      const found = await call('/api/search', { cookie: cookieA, value: { knowledgeBaseIds: [kbA.id, kbB.id], categoryIds: [air], query: 'PM2.5 日平均限值是多少？' } });
      assert.equal(found.response.status, 200, found.text);
      const result = found.data as SearchResponse;
      assert.equal(result.retrievalMode, 'hybrid');
      assert.equal(result.scope.documents, 2);
      assert.ok(result.results.some(item => item.documentId === tableDoc.id && item.text.includes('75')));
      assert.ok(result.results.every(item => [airDoc.id, tableDoc.id].includes(item.documentId)));
      assert.ok(!found.text.includes('PRIVATE_SENTINEL'));
      tableEvidence = result.results.find(item => item.documentId === tableDoc.id)!;
      const waterResult = await call('/api/search', { cookie: cookieA, value: { knowledgeBaseIds: [kbA.id], categoryIds: [water], query: '水处理 监测频次' } });
      waterEvidence = (waterResult.data as SearchResponse).results.find(item => item.documentId === waterDoc.id)!;
      assert.ok(waterEvidence);
      const exactCategory = await call('/api/search', { cookie: cookieA, value: { knowledgeBaseIds: [kbA.id], categoryIds: [air], includeDescendants: false, query: '监测' } });
      assert.equal(exactCategory.data.scope.documents, 1);
      assert.ok(exactCategory.data.results.every((item: Evidence) => item.documentId === airDoc.id));
    });

    await t.test('parsed document views require the owning session and expose current source text', async () => {
      const route = `/api/documents/${airDoc.id}/parsed`;
      assert.equal((await call(route)).response.status, 401);
      assert.equal((await call(route, { cookie: cookieB })).response.status, 404);
      const view = await call(route, { cookie: cookieA });
      assert.equal(view.response.status, 200);
      assert.equal(view.data.revision, airDoc.revision);
      assert.match(view.data.text, /每季度一次/);
    });

    await t.test('UI source previews are signed, current, owner-only and never add model requests', async () => {
      const route = `/api/evidence/${encodeURIComponent(tableEvidence.id)}/preview`;
      const before = { chatRequests, routingRequests, embeddingRequests };
      assert.equal((await call(route)).response.status, 401);
      assert.equal((await call(route, { cookie: cookieB })).response.status, 404);
      assert.equal((await call(`/api/evidence/${encodeURIComponent(tableEvidence.id.slice(0, -8) + 'tampered')}/preview`, { cookie: cookieA })).response.status, 404);
      const result = await call(route, { cookie: cookieA });
      assert.equal(result.response.status, 200, result.text);
      const preview = result.data as EvidencePreview;
      assert.equal(preview.documentId, tableDoc.id);
      assert.equal(preview.revision, tableDoc.revision);
      assert.equal(preview.format, 'markdown');
      assert.ok(preview.blocks.some(block => block.highlight && block.kind === 'table' && block.rows?.some(row => row.includes('75'))));
      assert.match(preview.sourceText, /75/);
      assert.ok(!result.text.includes('PRIVATE_SENTINEL'));
      assert.match(result.response.headers.get('cache-control')!, /no-store/);
      assert.equal(result.response.headers.get('cross-origin-resource-policy'), 'same-origin');
      await collections.documents.updateOne({ _id: tableDoc.id, ownerId: ownerA }, { $set: { deleteRequested: true } });
      try { assert.equal((await call(route, { cookie: cookieA })).response.status, 404); }
      finally { await collections.documents.updateOne({ _id: tableDoc.id, ownerId: ownerA }, { $unset: { deleteRequested: '' } }); }
      await collections.documents.updateOne({ _id: tableDoc.id, ownerId: ownerA }, { $set: { revision: '0'.repeat(64) } });
      try { assert.equal((await call(route, { cookie: cookieA })).response.status, 404); }
      finally { await collections.documents.updateOne({ _id: tableDoc.id, ownerId: ownerA }, { $set: { revision: tableDoc.revision } }); }
      assert.deepEqual({ chatRequests, routingRequests, embeddingRequests }, before);
      assert.equal((await call('/api/chat', { cookie: cookieA, value: { message: 'x', scope: { knowledgeBaseIds: [kbA.id] }, image_url: 'data:image/png;base64,AAAA' } })).response.status, 400);
    });

    await t.test('PDF preview coalesces rendering, bounds pages, isolates geometry lanes and rejects stale cached access', async () => {
      const created = await call('/api/knowledge-bases', { cookie: cookieA, value: { name: 'UI PDF preview test' } });
      assert.equal(created.response.status, 201, created.text);
      const kb = created.data.id as string;
      const originalFetch = globalThis.fetch;
      try {
        const bytes = simpleDigitalPdf();
        const form = new FormData();
        form.append('files', new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }), 'source.pdf');
        const uploaded = await call(`/api/knowledge-bases/${kb}/documents`, { cookie: cookieA, form });
        assert.equal(uploaded.response.status, 202, uploaded.text);
        const document = await ready(uploaded.data[0].id, ownerA);
        const record = (await collections.documents.findOne({ _id: document.id, ownerId: ownerA }))!;
        const manifest = JSON.parse(await readFile(record.artifactPath!, 'utf8'));
        for (const block of manifest.blocks) delete block.sourceLocations;
        await writeFile(record.artifactPath!, JSON.stringify(manifest));
        const found = await call('/api/search', { cookie: cookieA, value: { knowledgeBaseIds: [kb], documentIds: [document.id], query: 'Air monitoring samples' } });
        assert.equal(found.response.status, 200, found.text);
        const evidence = (found.data as SearchResponse).results.find(source => source.documentId === document.id)!;
        assert.ok(evidence);
        const route = `/api/evidence/${encodeURIComponent(evidence.id)}/preview/pdf?page=1`;
        const png = await readFile(new URL('../client/public/favicon-32x32.png', import.meta.url));
        const response: EvidencePdfPreview = { version: 1, page: 1, width: png.readUInt32BE(16), height: png.readUInt32BE(20),
          imageBase64: png.toString('base64'), regions: [{ kind: 'text', text: 'Air monitoring report.', box: [0.1, 0.1, 0.7, 0.1] }] };
        const modes: string[] = [];
        let releaseLocalization!: () => void;
        let localizationStarted!: () => void;
        const localizationGate = new Promise<void>(resolve => { releaseLocalization = resolve; });
        const localizationReady = new Promise<void>(resolve => { localizationStarted = resolve; });
        let localizationSignal: AbortSignal | null | undefined;
        globalThis.fetch = (async (input, init) => {
          if (String(input) !== `${config.parserUrl}/preview/pdf`) return originalFetch(input, init);
          const body = init?.body as globalThis.FormData;
          assert.ok(['1', '2'].includes(String(body.get('page'))));
          assert.deepEqual(Buffer.from(await (body.get('file') as File).arrayBuffer()), bytes);
          modes.push(String(body.get('locate')));
          if (body.get('locate') === 'true') { localizationSignal = init?.signal; localizationStarted(); await localizationGate; }
          await new Promise(resolve => setTimeout(resolve, 30));
          return new Response(JSON.stringify({ ...response, page: Number(body.get('page')), regions: body.get('locate') === 'true' ? response.regions : [] }),
            { headers: { 'content-type': 'application/json' } });
        }) as typeof globalThis.fetch;
        const before = { chatRequests, routingRequests, embeddingRequests };
        const cancelledController = new AbortController();
        const cancelled = fetch(`${base}${route}`, { dispatcher, signal: cancelledController.signal, headers: { cookie: cookieA } });
        void cancelled.catch(() => {});
        await localizationReady;
        const pending = [call(route, { cookie: cookieA }), call(route, { cookie: cookieA })];
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          const fast = await Promise.race([call(`${route}&locate=false`, { cookie: cookieA }), new Promise<never>((_resolve, reject) => {
            timeout = setTimeout(() => reject(new Error('Image rendering must not wait for slow OCR localization')), 3000);
          })]);
          assert.equal(fast.response.status, 200, fast.text);
          assert.deepEqual(fast.data.regions, [], 'The page image is available while OCR is still pending');
          cancelledController.abort();
          await assert.rejects(cancelled, { name: 'AbortError' });
          await new Promise(resolve => setTimeout(resolve, 30));
          assert.equal(localizationSignal?.aborted, false, 'Cancelling one shared consumer must preserve the remaining consumers');
        } finally {
          cancelledController.abort();
          if (timeout) clearTimeout(timeout);
          releaseLocalization();
        }
        const [first, second] = await Promise.all(pending);
        assert.equal(first.response.status, 200, first.text);
        assert.equal(second.response.status, 200, second.text);
        assert.deepEqual(modes, ['true', 'false'], 'Concurrent localization consumers share one job; the fast image uses its own lane');
        assert.equal((await call(route, { cookie: cookieA })).response.status, 200);
        assert.equal(modes.length, 2, 'A private current-version cache avoids rendering twice');
        assert.equal((await call(`${route}&locate=false`, { cookie: cookieA })).response.status, 200);
        assert.equal(modes.length, 2, 'Image-only cache is reused independently of derived geometry');
        assert.equal((await call(`${route}&locate=invalid`, { cookie: cookieA })).response.status, 400);
        assert.equal((await call(route, { cookie: cookieB })).response.status, 404);
        assert.equal((await call(route)).response.status, 401);
        assert.equal((await call(route.replace('page=1', 'page=2'), { cookie: cookieA })).response.status, 400);
        const metadata = await call(`/api/evidence/${encodeURIComponent(evidence.id)}/preview`, { cookie: cookieA });
        const highlights = new Set((metadata.data as EvidencePreview).blocks.filter(block => block.highlight).map(block => block.id));
        for (const block of manifest.blocks) if (highlights.has(block.id)) block.sourceLocations = [{ page: 1, box: [0.1, 0.1, 0.7, 0.1] }];
        await writeFile(record.artifactPath!, JSON.stringify(manifest));
        const updatedMetadata = await call(`/api/evidence/${encodeURIComponent(evidence.id)}/preview`, { cookie: cookieA });
        assert.equal(updatedMetadata.response.status, 200, updatedMetadata.text);
        assert.ok((updatedMetadata.data as EvidencePreview).blocks.filter(block => block.highlight)
          .every(block => block.sourceLocations?.some(location => location.page === 1)),
        'The metadata cache must observe changed artifact geometry even with the same signed revision');
        assert.equal((await call(route, { cookie: cookieA })).response.status, 200);
        assert.deepEqual(modes, ['true', 'false'], 'Stored geometry reuses the image-only cache without rerunning localization');
        // Simulate a parser-reported adjacent context page; this renderer stub
        // isolates routing behavior from the PDF rasterizer's own page checks.
        manifest.pageCount = 2;
        await writeFile(record.artifactPath!, JSON.stringify(manifest));
        const background = await call(route.replace('page=1', 'page=2'), { cookie: cookieA });
        assert.equal(background.response.status, 200, background.text);
        assert.deepEqual(modes, ['true', 'false', 'false'], 'A known non-hit context page must render without OCR localization');
        await collections.documents.updateOne({ _id: document.id, ownerId: ownerA }, { $set: { revision: 'f'.repeat(64) } });
        try { assert.equal((await call(route, { cookie: cookieA })).response.status, 404); }
        finally { await collections.documents.updateOne({ _id: document.id, ownerId: ownerA }, { $set: { revision: document.revision } }); }
        await collections.documents.updateOne({ _id: document.id, ownerId: ownerA }, { $set: { deleteRequested: true } });
        try { assert.equal((await call(route, { cookie: cookieA })).response.status, 404); }
        finally { await collections.documents.updateOne({ _id: document.id, ownerId: ownerA }, { $unset: { deleteRequested: '' } }); }
        assert.deepEqual({ chatRequests, routingRequests, embeddingRequests }, before);
      } finally {
        globalThis.fetch = originalFetch;
        await call(`/api/knowledge-bases/${kb}`, { method: 'DELETE', cookie: cookieA });
      }
    });

    await t.test('knowledge-base avatars persist with creation and edits and remain private to their owner', async () => {
      assert.match(kbA.avatarUrl!, new RegExp(`/api/knowledge-bases/${kbA.id}/avatar\\?v=`));
      assert.equal(kbB.avatarUrl, null);
      const readAvatar = async () => {
        const response = await fetch(`${base}${kbA.avatarUrl}`, { dispatcher, headers: { cookie: cookieA } });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('content-type'), 'image/png');
        assert.match(response.headers.get('cache-control')!, /no-store/);
        const bytes = Buffer.from(await response.arrayBuffer());
        assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
        return bytes;
      };
      const original = await readAvatar();
      assert.equal((await call(kbA.avatarUrl!, { cookie: cookieB })).response.status, 404);
      assert.equal((await call(kbA.avatarUrl!)).response.status, 401);
      assert.equal((await call(`/api/knowledge-bases/${kbA.id}`, { method: 'PUT', cookie: cookieB, value: { avatar: null } })).response.status, 404);
      const unchanged = await call(`/api/knowledge-bases/${kbA.id}`, { method: 'PUT', cookie: cookieA, value: { description: 'Avatar retained' } });
      assert.equal(unchanged.data.avatarUrl, kbA.avatarUrl);
      assert.deepEqual(await readAvatar(), original);
      const catalog = await call('/api/knowledge-bases', { cookie: cookieA });
      assert.ok(!catalog.text.includes('avatarData') && !catalog.text.includes('base64'));
      for (const value of ['https://example.test/avatar.png', 'data:image/svg+xml;base64,PHN2Zy8+', 'data:image/png;base64,AAAA']) {
        const invalid = await call(`/api/knowledge-bases/${kbA.id}`, { method: 'PUT', cookie: cookieA, value: { avatar: value } });
        assert.equal(invalid.response.status, 400, invalid.text);
      }
      const before = await collections.knowledgeBases.countDocuments({ ownerId: ownerA });
      const invalidCreate = await call('/api/knowledge-bases', { cookie: cookieA, value: { name: 'Invalid avatar', avatar: 'data:image/png;base64,AAAA' } });
      assert.equal(invalidCreate.response.status, 400);
      assert.equal(await collections.knowledgeBases.countDocuments({ ownerId: ownerA }), before);
      const removed = await call(`/api/knowledge-bases/${kbA.id}`, { method: 'PUT', cookie: cookieA, value: { avatar: null } });
      assert.equal(removed.data.avatarUrl, null);
      assert.equal((await call(kbA.avatarUrl!, { cookie: cookieA })).response.status, 404);
      const restored = await call(`/api/knowledge-bases/${kbA.id}`, { method: 'PUT', cookie: cookieA, value: { avatar } });
      assert.equal(restored.response.status, 200, restored.text);
      assert.ok(restored.data.avatarUrl);
    });

    await t.test('bulk upload retries are idempotent, account scoped and compatible with paginated category management', async () => {
      const temporaryBases: Array<{ id: string; cookie: string }> = [];
      const syntheticIds: string[] = [];
      try {
        const createBase = async (cookie: string, enhancedParsing: boolean) => {
          const created = await call('/api/knowledge-bases', { cookie, value: { name: '批量上传测试', enhancedParsing } });
          assert.equal(created.response.status, 201, created.text);
          assert.equal(Object.hasOwn(created.data, 'enhancedParsing'), false, 'Legacy parser flags must not remain a product setting');
          temporaryBases.push({ id: created.data.id, cookie });
          return created.data as KnowledgeBase;
        };
        const bulkA = await createBase(cookieA, true);
        const bulkB = await createBase(cookieB, false);
        const internalBase = await collections.knowledgeBases.findOne({ _id: bulkA.id, ownerId: ownerA });
        assert.ok(internalBase);
        const hiddenRun = randomUUID();
        await collections.knowledgeBases.updateOne({ _id: bulkA.id, ownerId: ownerA }, { $set: { rebuildIntent: {
          runId: hiddenRun, selection: internalBase.embeddingModel, fingerprint: internalBase.fingerprint, createdAt: new Date().toISOString(),
        } } });
        try {
          const catalog = await call('/api/knowledge-bases', { cookie: cookieA });
          assert.equal(catalog.response.status, 200, catalog.text);
          assert.ok(!catalog.text.includes('rebuildIntent') && !catalog.text.includes(hiddenRun), 'Recovery intents must remain server-only metadata');
        } finally {
          await collections.knowledgeBases.updateOne({ _id: bulkA.id, ownerId: ownerA, 'rebuildIntent.runId': hiddenRun }, { $unset: { rebuildIntent: '' } });
        }
        const category = async (kb: string, cookie: string, name: string, parentId: string | null = null) => {
          const created = await call(`/api/knowledge-bases/${kb}/categories`, { cookie, value: { name, parentId,
            routingTags: { useCase: '批量文档测试资料', exampleQuestions: ['资料有哪些？', '文档如何检索？', '监测结果是什么？'] } } });
          assert.equal(created.response.status, 201, created.text);
          return created.data.id as string;
        };
        const parent = await category(bulkA.id, cookieA, '父分类');
        const descendant = await category(bulkA.id, cookieA, '子分类', parent);
        const other = await category(bulkA.id, cookieA, '其他分类');
        const foreign = await category(bulkB.id, cookieB, '账户B分类');
        const ids = Array.from({ length: 3 }, () => randomUUID());
        const texts = ['批量资料甲。监测频次为每季度一次。', '批量资料乙。监测频次为每月一次。', '批量资料丙。监测频次为每天一次。'];
        const batch = async (kb: string, cookie: string, categoryId: string, uploadIds: unknown, contents: string[] = texts) => {
          const form = new FormData();
          for (const [index, text] of contents.entries()) form.append('files', new Blob([text], { type: 'text/plain' }), `批量文件-${index}.txt`);
          form.append('categoryId', categoryId);
          form.append('uploadIds', typeof uploadIds === 'string' ? uploadIds : JSON.stringify(uploadIds));
          return call(`/api/knowledge-bases/${kb}/documents`, { cookie, form });
        };
        const accepted = await batch(bulkA.id, cookieA, parent, ids);
        assert.equal(accepted.response.status, 202, accepted.text);
        assert.equal(accepted.data.length, 3);
        assert.deepEqual(accepted.data.map((document: KnowledgeDocument) => document.filename), ['批量文件-0.txt', '批量文件-1.txt', '批量文件-2.txt']);
        const originalIds = accepted.data.map((document: KnowledgeDocument) => document.id) as string[];
        await Promise.all(originalIds.map(id => ready(id, ownerA)));
        const requestsBeforeRetry = embeddingRequests;
        const repeated = await batch(bulkA.id, cookieA, parent, ids);
        assert.equal(repeated.response.status, 202, repeated.text);
        assert.deepEqual(repeated.data.map((document: KnowledgeDocument) => document.id), originalIds);
        assert.equal(await collections.documents.countDocuments({ ownerId: ownerA, knowledgeBaseId: bulkA.id }), 3);
        assert.equal(embeddingRequests, requestsBeforeRetry, 'Identical retries must not restart vectorization');
        const differentTarget = await batch(bulkA.id, cookieA, other, ids);
        assert.equal(differentTarget.response.status, 202, differentTarget.text);
        assert.deepEqual(differentTarget.data.map((document: KnowledgeDocument) => document.categoryId), [parent, parent, parent], 'A retry target must not overwrite current classification');
        const previousRevision = repeated.data[0].revision;
        const moved = await call(`/api/documents/${originalIds[0]}`, { cookie: cookieA, method: 'PUT', value: { categoryId: descendant } });
        assert.equal(moved.response.status, 200, moved.text);
        const oldTargetRetry = await batch(bulkA.id, cookieA, parent, ids);
        assert.equal(oldTargetRetry.response.status, 202, oldTargetRetry.text);
        assert.equal(oldTargetRetry.data[0].categoryId, descendant);
        assert.equal(oldTargetRetry.data[0].revision, previousRevision);
        const movedToDefault = await call(`/api/documents/${originalIds[0]}`, { cookie: cookieA, method: 'PUT', value: { categoryId: null } });
        assert.equal(movedToDefault.response.status, 200, movedToDefault.text);
        const defaultRetry = await batch(bulkA.id, cookieA, parent, ids);
        assert.equal(defaultRetry.response.status, 202, defaultRetry.text);
        assert.equal(defaultRetry.data[0].categoryId, null);
        assert.equal(defaultRetry.data[0].revision, previousRevision);
        assert.equal(embeddingRequests, requestsBeforeRetry, 'Classification and retries retain the existing vector revision');
        assert.equal((await call(`/api/documents/${originalIds[0]}`, { cookie: cookieA, method: 'PUT', value: { categoryId: parent } })).response.status, 200);
        const renamed = new FormData();
        renamed.append('files', new Blob([texts[0]], { type: 'text/plain' }), 'different-name.txt');
        renamed.append('categoryId', parent); renamed.append('uploadIds', JSON.stringify([ids[0]]));
        assert.equal((await call(`/api/knowledge-bases/${bulkA.id}/documents`, { cookie: cookieA, form: renamed })).response.status, 409, 'Retry identity must still bind the original filename');
        const replaced = await batch(bulkA.id, cookieA, parent, [ids[0]], ['同一上传标识替换了文件内容']);
        assert.equal(replaced.response.status, 409, replaced.text);
        const original = await call(`/api/documents/${originalIds[0]}/file`, { cookie: cookieA });
        assert.equal(original.text, texts[0]);
        for (const malformed of ['not-json', [randomUUID()], ['not-a-uuid', randomUUID(), randomUUID()]]) {
          const rejected = await batch(bulkA.id, cookieA, parent, malformed);
          assert.equal(rejected.response.status, 400, rejected.text);
        }
        assert.equal((await batch(bulkA.id, cookieB, parent, ids)).response.status, 404);
        const separate = await batch(bulkB.id, cookieB, foreign, [ids[0]], [texts[0]]);
        assert.equal(separate.response.status, 202, separate.text);
        assert.notEqual(separate.data[0].id, originalIds[0]);
        await ready(separate.data[0].id, ownerB);
        assert.equal((await call(`/api/documents/${originalIds[0]}/file`, { cookie: cookieB })).response.status, 404);
        assert.equal((await call(`/api/documents/${separate.data[0].id}/file`, { cookie: cookieA })).response.status, 404);

        const tooMany = await batch(bulkA.id, cookieA, parent, Array.from({ length: 11 }, () => randomUUID()), Array(11).fill('small file'));
        assert.equal(tooMany.response.status, 400, tooMany.text);
        assert.equal(tooMany.data.code, 'LIMIT_FILE_COUNT');
        assert.equal(await collections.documents.countDocuments({ ownerId: ownerA, knowledgeBaseId: bulkA.id }), 3);

        const template = await collections.documents.findOne({ _id: originalIds[0], ownerId: ownerA });
        assert.ok(template);
        const rows = Array.from({ length: 23 }, (_, index) => {
          const _id = randomUUID(); syntheticIds.push(_id);
          return { ...template, _id, uploadId: undefined, indexTask: undefined, indexingRunId: index === 0 ? randomUUID() : undefined,
            filename: index === 0 ? '样本[特殊].txt' : `分页样本-${String(index).padStart(2, '0')}.txt`,
            categoryId: index === 21 ? null : index >= 20 ? other : descendant,
            status: index >= 17 && index <= 19 ? 'pending' as const : index === 20 ? 'error' as const : 'ready' as const,
            deleteRequested: index === 22,
            createdAt: new Date(Date.now() - (index + 1) * 1000).toISOString() };
        });
        await collections.documents.insertMany(rows);
        const foreignId = randomUUID(); syntheticIds.push(foreignId);
        await collections.documents.insertOne({ ...template, _id: foreignId, uploadId: undefined, ownerId: ownerB,
          indexTask: undefined, indexingRunId: undefined, filename: 'OWNER_B_PAGINATION_PRIVATE.txt' });
        const page = await call(`/api/knowledge-bases/${bulkA.id}/documents?paginated=1&page=1&pageSize=7`, { cookie: cookieA });
        assert.equal(page.response.status, 200, page.text);
        assert.equal(page.data.items.length, 7);
        assert.equal(page.data.total, 25);
        assert.equal(page.data.page, 1);
        assert.equal(page.data.pageSize, 7);
        assert.equal(page.data.summary.total, 25);
        assert.equal(page.data.summary.ready, 21);
        assert.equal(page.data.summary.processing, 4);
        assert.equal(page.data.summary.reprocessing, 1, 'An available revision can also be reindexing');
        assert.equal(page.data.summary.failed, 1);
        assert.equal(page.data.summary.unclassified, 1);
        assert.equal(page.data.summary.categoryCounts[parent], 3);
        assert.equal(page.data.summary.categoryCounts[descendant], 20);
        assert.equal(page.data.summary.categoryCounts[other], 1);
        assert.ok(!page.text.includes('OWNER_B_PAGINATION_PRIVATE'));
        const ownCatalog = await call('/api/knowledge-bases', { cookie: cookieA });
        const summary = ownCatalog.data.find((item: KnowledgeBase) => item.id === bulkA.id);
        assert.equal(summary.documentCount, 25);
        assert.equal(summary.readyDocumentCount, 21);
        assert.equal(summary.processingDocumentCount, 4);
        assert.equal(summary.reprocessingDocumentCount, 1);
        assert.equal(summary.failedDocumentCount, 1);
        const otherCatalog = await call('/api/knowledge-bases', { cookie: cookieB });
        assert.ok(!otherCatalog.data.some((item: KnowledgeBase) => item.id === bulkA.id), 'Activity must remain owner-scoped');
        const otherSummary = otherCatalog.data.find((item: KnowledgeBase) => item.id === bulkB.id);
        assert.equal(otherSummary.documentCount, 1);
        assert.equal(otherSummary.processingDocumentCount, 0);
        for (const forbidden of ['filePath', 'artifactPath', 'uploadId', 'indexTask', 'ownerId']) assert.ok(!page.text.includes(`"${forbidden}"`));
        const secondPage = await call(`/api/knowledge-bases/${bulkA.id}/documents?paginated=1&page=2&pageSize=7`, { cookie: cookieA });
        assert.equal(secondPage.data.items.length, 7);
        assert.ok(secondPage.data.items.every((document: KnowledgeDocument) => !page.data.items.some((previous: KnowledgeDocument) => previous.id === document.id)));
        const scoped = await call(`/api/knowledge-bases/${bulkA.id}/documents?paginated=1&pageSize=40&categoryId=${parent}`, { cookie: cookieA });
        assert.equal(scoped.data.total, 23, 'Parent category management includes descendants');
        assert.deepEqual(scoped.data.summary, page.data.summary, 'Summary describes the whole KB, independent of current category');
        const literal = await call(`/api/knowledge-bases/${bulkA.id}/documents?paginated=1&search=${encodeURIComponent('[')}`, { cookie: cookieA });
        assert.equal(literal.response.status, 200, literal.text);
        assert.equal(literal.data.total, 1, 'Filename search treats regex metacharacters literally');
        assert.equal(literal.data.items[0].filename, '样本[特殊].txt');
        assert.deepEqual(literal.data.summary, page.data.summary);
        const unclassified = await call(`/api/knowledge-bases/${bulkA.id}/documents?paginated=1&categoryId=uncategorized`, { cookie: cookieA });
        assert.equal(unclassified.data.total, 1);
        assert.equal(unclassified.data.items[0].categoryId, null);
        const legacy = await call(`/api/knowledge-bases/${bulkA.id}/documents`, { cookie: cookieA });
        assert.ok(Array.isArray(legacy.data));
        assert.equal(legacy.data.length, 25);
        assert.equal((await call(`/api/knowledge-bases/${bulkA.id}/documents?paginated=1`, { cookie: cookieB })).response.status, 404);
        assert.equal((await call(`/api/knowledge-bases/${bulkA.id}/documents?paginated=1&page=-1`, { cookie: cookieA })).response.status, 400);
      } finally {
        if (syntheticIds.length) await collections.documents.deleteMany({ _id: { $in: syntheticIds }, ownerId: { $in: [ownerA, ownerB] } });
        for (const temporary of temporaryBases.reverse()) {
          const removed = await call(`/api/knowledge-bases/${temporary.id}`, { cookie: temporary.cookie, method: 'DELETE' });
          assert.equal(removed.response.status, 204, removed.text);
        }
      }
    });

    await t.test('concurrent deletion cannot remove a replacement uploaded with the same retry identity', async () => {
      const created = await call('/api/knowledge-bases', { cookie: cookieA, value: { name: '删除重传竞态测试' } });
      assert.equal(created.response.status, 201, created.text);
      const kb = created.data.id as string;
      const createdCategory = await call(`/api/knowledge-bases/${kb}/categories`, { cookie: cookieA, value: { name: '企业资料',
        routingTags: { useCase: '企业监测文件', exampleQuestions: ['企业有哪些资料？', '监测频次如何规定？', '监测指标是什么？'] } } });
      assert.equal(createdCategory.response.status, 201, createdCategory.text);
      const uploadId = randomUUID();
      const contents = '替换后的企业文件，监测频次为每月一次。';
      const send = async (text: string) => {
        const form = new FormData();
        form.append('files', new Blob([text], { type: 'text/plain' }), '企业文件.txt');
        form.append('categoryId', createdCategory.data.id);
        form.append('uploadIds', JSON.stringify([uploadId]));
        return call(`/api/knowledge-bases/${kb}/documents`, { cookie: cookieA, form });
      };
      const initial = await send('原始企业文件，监测频次为每季度一次。');
      assert.equal(initial.response.status, 202, initial.text);
      const id = initial.data[0].id as string;
      await ready(id, ownerA);
      const originalFindOne = collections.documents.findOne;
      const originalFindOneAndUpdate = collections.documents.findOneAndUpdate;
      let releaseFirst!: () => void;
      let releaseOldSecond!: () => void;
      let firstMarked!: () => void;
      let secondReadOld!: () => void;
      const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
      const oldSecondGate = new Promise<void>(resolve => { releaseOldSecond = resolve; });
      const marked = new Promise<void>(resolve => { firstMarked = resolve; });
      const secondLookup = new Promise<void>(resolve => { secondReadOld = resolve; });
      let lookupCount = 0;
      let markedCount = 0;
      // Gate only this test-owned document at an actual Mongo I/O boundary. The
      // previous implementation let both DELETEs pass this boundary concurrently;
      // its delayed second cleanup then removed the re-upload's immutable file.
      collections.documents.findOne = (async (...args: unknown[]) => {
        const found = await Reflect.apply(originalFindOne, collections.documents, args);
        const filter = args[0] as { _id?: string; ownerId?: string };
        if (filter._id === id && filter.ownerId === ownerA && ++lookupCount === 2) secondReadOld();
        return found;
      }) as typeof originalFindOne;
      collections.documents.findOneAndUpdate = (async (...args: unknown[]) => {
        const changed = await Reflect.apply(originalFindOneAndUpdate, collections.documents, args);
        const filter = args[0] as { _id?: string; ownerId?: string };
        const update = args[1] as { $set?: { deleteRequested?: boolean } };
        if (filter._id === id && filter.ownerId === ownerA && update.$set?.deleteRequested && changed) {
          if (++markedCount === 1) { firstMarked(); await firstGate; }
          else { secondReadOld(); await oldSecondGate; }
        }
        return changed;
      }) as typeof originalFindOneAndUpdate;
      const bounded = async (promise: Promise<void>, text: string) => Promise.race([promise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(text)), 5000).unref())]);
      let first: ReturnType<typeof call> | undefined;
      let second: ReturnType<typeof call> | undefined;
      try {
        first = call(`/api/documents/${id}`, { cookie: cookieA, method: 'DELETE' });
        void first.catch(() => {});
        await bounded(marked, 'First deletion did not reach its Mongo gate');
        second = call(`/api/documents/${id}`, { cookie: cookieA, method: 'DELETE' });
        void second.catch(() => {});
        await bounded(secondLookup, 'Second deletion did not read the pre-deletion document');
        await new Promise<void>(resolve => setImmediate(resolve));
        releaseFirst();
        assert.equal((await first).response.status, 204);
        const replacement = await send(contents);
        assert.equal(replacement.response.status, 202, replacement.text);
        assert.equal(replacement.data[0].id, id, 'Retry identity remains stable after a completed deletion');
        await ready(id, ownerA);
        releaseOldSecond();
        const secondResult = await second;
        assert.equal(secondResult.response.status, 404, 'The waiting DELETE must observe the original deletion, without cleaning the replacement');
        const source = await call(`/api/documents/${id}/file`, { cookie: cookieA });
        assert.equal(source.response.status, 200, source.text);
        assert.equal(source.text, contents);
        const record = await collections.documents.findOne({ _id: id, ownerId: ownerA });
        assert.equal(record?.status, 'ready');
        assert.equal(await readFile(record!.filePath, 'utf8'), contents);
      } finally {
        releaseFirst(); releaseOldSecond();
        await Promise.allSettled([first, second].filter((value): value is ReturnType<typeof call> => value !== undefined));
        collections.documents.findOne = originalFindOne;
        collections.documents.findOneAndUpdate = originalFindOneAndUpdate;
        const removed = await call(`/api/knowledge-bases/${kb}`, { cookie: cookieA, method: 'DELETE' });
        assert.equal(removed.response.status, 204, removed.text);
      }
    });

    await t.test('files can use the default category while explicit categories remain owned and nonempty categories protected', async () => {
      const before = await collections.documents.countDocuments({ ownerId: ownerA });
      const unclassified = await upload(ownerA, cookieA, kbA.id, null, 'uncategorized.txt', '临时未分类资料。');
      assert.equal(unclassified.categoryId, null);
      assert.equal((await collections.documents.findOne({ _id: unclassified.id, ownerId: ownerA }))?.categoryId, null);
      assert.equal(await collections.documents.countDocuments({ ownerId: ownerA }), before + 1);
      const deleted = await call(`/api/documents/${unclassified.id}`, { cookie: cookieA, method: 'DELETE' });
      assert.equal(deleted.response.status, 204, deleted.text);
      const revision = (await collections.documents.findOne({ _id: airDoc.id, ownerId: ownerA }))!.revision;
      const requests = embeddingRequests;
      const moved = await call(`/api/documents/${airDoc.id}`, { method: 'PUT', cookie: cookieA, value: { categoryId: null } });
      assert.equal(moved.response.status, 200, moved.text);
      assert.equal(moved.data.categoryId, null);
      assert.equal(moved.data.revision, revision);
      const restored = await call(`/api/documents/${airDoc.id}`, { method: 'PUT', cookie: cookieA, value: { categoryId: air } });
      assert.equal(restored.response.status, 200, restored.text);
      assert.equal(restored.data.revision, revision);
      assert.equal(embeddingRequests, requests, 'Classification changes must not call the embedding model');
      assert.equal((await call(`/api/documents/${airDoc.id}`, { method: 'PUT', cookie: cookieA, value: { categoryId: foreignDoc.categoryId } })).response.status, 404);
      const denied = await call(`/api/categories/${air}`, { method: 'DELETE', cookie: cookieA });
      assert.equal(denied.response.status, 409, denied.text);
      assert.equal(denied.data.code, 'CATEGORY_HAS_DOCUMENTS');
      assert.ok(await collections.categories.findOne({ _id: child, ownerId: ownerA }));
      assert.equal((await collections.documents.findOne({ _id: airDoc.id }))?.categoryId, air);
      const tags = { useCase: 'empty', exampleQuestions: ['one?', 'two?', 'three?'] };
      const empty = await call(`/api/knowledge-bases/${kbA.id}/categories`, { cookie: cookieA, value: { name: 'empty', routingTags: tags } });
      assert.equal((await call(`/api/categories/${empty.data.id}`, { method: 'DELETE', cookie: cookieA })).response.status, 204);
      const chatManual = await call('/api/chat', { cookie: cookieA, value: { message: 'test', scope: { knowledgeBaseIds: [kbA.id] }, routingMode: 'manual' } });
      assert.equal(chatManual.response.status, 400);
      const chatCategory = await call('/api/chat', { cookie: cookieA, value: { message: 'test', scope: { knowledgeBaseIds: [kbA.id], categoryIds: [air] } } });
      assert.equal(chatCategory.response.status, 400, 'Chat selects KBs; categories are selected by the LLM');
    });

    await t.test('category creation stays serialized with parent and knowledge-base deletion', async () => {
      const tags = { useCase: '分类并发检查', exampleQuestions: ['有哪些资料？', '如何分类？', '如何监测？'] };
      for (const target of ['parent', 'knowledge-base'] as const) {
        const created = await call('/api/knowledge-bases', { cookie: cookieA, value: { name: `Category race ${target}` } });
        assert.equal(created.response.status, 201, created.text);
        const kb = created.data.id as string;
        const parent = await call(`/api/knowledge-bases/${kb}/categories`, { cookie: cookieA, value: { name: 'Parent', routingTags: tags } });
        assert.equal(parent.response.status, 201, parent.text);
        const insert = collections.categories.insertOne.bind(collections.categories);
        let enter!: () => void;
        let release!: () => void;
        const entered = new Promise<void>(resolve => { enter = resolve; });
        const paused = new Promise<void>(resolve => { release = resolve; });
        let creating: ReturnType<typeof call> | undefined;
        let deleting: ReturnType<typeof call> | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        collections.categories.insertOne = async (...args) => {
          if (args[0].knowledgeBaseId === kb) { enter(); await paused; }
          return insert(...args);
        };
        try {
          creating = call(`/api/knowledge-bases/${kb}/categories`, { cookie: cookieA,
            value: { name: 'Child', parentId: parent.data.id, routingTags: tags } });
          await Promise.race([entered, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Category insertion did not start')), 3000);
          })]);
          clearTimeout(timer);
          deleting = call(target === 'parent' ? `/api/categories/${parent.data.id}` : `/api/knowledge-bases/${kb}`,
            { cookie: cookieA, method: 'DELETE' });
          const early = await Promise.race([deleting.then(() => true), new Promise<boolean>(resolve => {
            timer = setTimeout(() => resolve(false), 150);
          })]);
          assert.equal(early, false, `${target} deletion must wait for the pending child insertion`);
          release();
          const [child, removed] = await Promise.all([creating, deleting]);
          assert.equal(child.response.status, 201, child.text);
          assert.equal(removed.response.status, 204, removed.text);
          assert.equal(await collections.categories.countDocuments({ ownerId: ownerA, knowledgeBaseId: kb }), 0,
            'Deletion must include the newly inserted child instead of leaving an orphan');
          const stale = await call(`/api/knowledge-bases/${kb}/categories`, { cookie: cookieA,
            value: { name: 'Stale child', parentId: parent.data.id, routingTags: tags } });
          assert.equal(stale.response.status, 404, stale.text);
        } finally {
          clearTimeout(timer);
          release();
          await Promise.allSettled([creating, deleting].filter(Boolean));
          collections.categories.insertOne = insert;
          if (await collections.knowledgeBases.findOne({ _id: kb, ownerId: ownerA })) await instance!.engine.removeKnowledgeBase(ownerA, kb);
          await collections.categories.deleteMany({ ownerId: ownerA, knowledgeBaseId: kb });
        }
      }
    });

    await t.test('default unclassified retrieval combines only routed categories and preserves REST/MCP token boundaries', async () => {
      const temporaryBases: Array<{ id: string; cookie: string }> = [];
      let localClient: Client | undefined;
      const savedRouting = nextRoutingOutput;
      const createBase = async (cookie: string) => {
        const created = await call('/api/knowledge-bases', { cookie, value: { name: '未分类默认检索验证', description: '企业环境监测和许可资料，用于默认目录提示。' } });
        assert.equal(created.response.status, 201, created.text);
        temporaryBases.push({ id: created.data.id, cookie });
        return created.data.id as string;
      };
      const createToken = async (scope: object) => {
        const created = await call('/api/tokens', { cookie: cookieA, value: { name: '默认分类范围测试', scope } });
        assert.equal(created.response.status, 201, created.text);
        return created.data.token as string;
      };
      const connectMcp = async (token: string) => {
        await localClient?.close();
        localClient = new Client({ name: 'LoreFerry-unclassified-test', version: '1.0.0' }, { capabilities: {} });
        await localClient.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
          requestInit: { headers: { authorization: `Bearer ${token}` } },
          reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 100, maxReconnectionDelay: 100, reconnectionDelayGrowFactor: 1 },
        }), { timeout: 10_000 });
        return localClient;
      };
      try {
        const kb = await createBase(cookieA);
        const foreignKb = await createBase(cookieB);
        const unclassified = await upload(ownerA, cookieA, kb, null, '未分类监测.md', '# 监测资料\n\nDEFAULT_UNCLASSIFIED_SENTINEL 监测频次为每周一次。');
        const foreign = await upload(ownerB, cookieB, foreignKb, null, '私密未分类监测.md', '# 监测资料\n\nFOREIGN_DEFAULT_SENTINEL 监测频次为每小时一次。');
        assert.equal(unclassified.categoryId, null);
        const startRouting = routingRequests;
        const alone = await call('/api/search', { cookie: cookieA, value: { knowledgeBaseIds: [kb, foreignKb], query: '监测频次', topK: 20 } });
        assert.equal(alone.response.status, 200, alone.text);
        assert.equal(alone.data.scope.documents, 1);
        assert.deepEqual(alone.data.routing.selectedCategories, []);
        assert.equal(alone.data.routing.includedUnclassifiedDocuments, 1);
        assert.ok(routingRequests > startRouting, 'The model receives authorized default directory metadata even when normal categories are empty');
        {
          const catalog = routingInputs.at(-1)!;
          assert.deepEqual(catalog.candidates, [], 'Default-only scopes expose no invented normal categories');
          assert.deepEqual(catalog.unclassifiedDirectories, [{ knowledgeBaseId: kb, knowledgeBaseName: '未分类默认检索验证',
            knowledgeBaseDescription: '企业环境监测和许可资料，用于默认目录提示。', name: '未分类', automatic: true, documentCount: 1 }]);
          assert.ok(!JSON.stringify(catalog).includes('DEFAULT_UNCLASSIFIED_SENTINEL') && !JSON.stringify(catalog).includes('FOREIGN_DEFAULT_SENTINEL'), 'Router receives directory descriptions rather than source document bodies');
        }
        assert.ok(alone.data.results.some((item: Evidence) => item.documentId === unclassified.id));
        assert.ok(!alone.text.includes('FOREIGN_DEFAULT_SENTINEL'));
        const unrelated = await call('/api/search', { cookie: cookieA, value: {
          knowledgeBaseIds: [kb], query: 'unrelated sentinel', topK: 6,
        } });
        assert.equal(unrelated.response.status, 200, unrelated.text);
        assert.ok(unrelated.data.candidateCount > 0);
        assert.equal(unrelated.data.evidenceStatus, 'insufficient');
        assert.deepEqual(unrelated.data.results, []);

        const addCategory = async (name: string) => {
          const created = await call(`/api/knowledge-bases/${kb}/categories`, { cookie: cookieA, value: { name,
            routingTags: { useCase: `${name}监测资料`, exampleQuestions: ['监测频次是多少？', '多久监测一次？', '监测如何安排？'] } } });
          assert.equal(created.response.status, 201, created.text); return created.data.id as string;
        };
        const selectedCategory = await addCategory('所选资料');
        const otherCategory = await addCategory('未选资料');
        const selected = await upload(ownerA, cookieA, kb, selectedCategory, '已选监测.md', '# 监测资料\n\nSELECTED_CLASS_SENTINEL 监测频次为每月一次。');
        const other = await upload(ownerA, cookieA, kb, otherCategory, '未选监测.md', '# 监测资料\n\nUNSELECTED_CLASS_SENTINEL 监测频次为每天一次。');
        const orphan = await upload(ownerA, cookieA, kb, null, '历史失效分类监测.md', '# 监测资料\n\nORPHAN_CLASS_SENTINEL 监测频次为每两周一次。');
        const invalidCategoryId = randomUUID();
        await collections.documents.updateOne({ _id: orphan.id, ownerId: ownerA }, { $set: { categoryId: invalidCategoryId } });
        const expectedDefault = new Set([unclassified.id, orphan.id]);
        nextRoutingOutput = JSON.stringify({ categoryIds: [selectedCategory] });
        const combined = await call('/api/search', { cookie: cookieA, value: { knowledgeBaseIds: [kb, foreignKb], query: '监测频次', topK: 20, maxTokens: 12000 } });
        assert.equal(combined.response.status, 200, combined.text);
        assert.equal(combined.data.scope.documents, 3);
        assert.equal(combined.data.routing.includedUnclassifiedDocuments, 2);
        assert.deepEqual(combined.data.routing.selectedCategories.map((item: { id: string }) => item.id), [selectedCategory]);
        assert.deepEqual(new Set(combined.data.results.map((item: Evidence) => item.documentId)), new Set([...expectedDefault, selected.id]));
        assert.ok(!combined.text.includes('UNSELECTED_CLASS_SENTINEL') && !combined.text.includes('FOREIGN_DEFAULT_SENTINEL'));
        assert.deepEqual(new Set(routingInputs.at(-1)!.candidates.map(item => item.id)), new Set([selectedCategory, otherCategory]));
        assert.ok(!JSON.stringify(routingInputs.at(-1)).includes(invalidCategoryId), 'Invalid category references form default scope, never routing metadata');
        nextRoutingOutput = '{"categoryIds":[]}';
        const emptyDecision = await call('/api/search', { cookie: cookieA, value: { knowledgeBaseIds: [kb], query: '监测频次', topK: 20 } });
        assert.equal(emptyDecision.response.status, 200, emptyDecision.text);
        assert.equal(emptyDecision.data.scope.documents, 2);
        assert.deepEqual(new Set(emptyDecision.data.results.map((item: Evidence) => item.documentId)), expectedDefault);
        assert.ok(!emptyDecision.text.includes('SELECTED_CLASS_SENTINEL'), 'No selected category must not trigger full-library fallback');

        const revision = unclassified.revision;
        const beforeMove = embeddingRequests;
        const toCategory = await call(`/api/documents/${unclassified.id}`, { cookie: cookieA, method: 'PUT', value: { categoryId: selectedCategory } });
        assert.equal(toCategory.response.status, 200, toCategory.text);
        assert.equal(toCategory.data.revision, revision);
        const toDefault = await call(`/api/documents/${unclassified.id}`, { cookie: cookieA, method: 'PUT', value: { categoryId: null } });
        assert.equal(toDefault.response.status, 200, toDefault.text);
        assert.equal(toDefault.data.categoryId, null);
        assert.equal(toDefault.data.revision, revision);
        assert.equal(embeddingRequests, beforeMove);
        assert.equal((await collections.documents.findOne({ _id: unclassified.id, ownerId: ownerA }))?.indexingRunId, undefined);

        const otherOwnedKb = await createBase(cookieA);
        const misplaced = await upload(ownerA, cookieA, otherOwnedKb, null, '跨库失效分类监测.md', '# 监测资料\n\nCROSS_KB_DAMAGED_SENTINEL 监测频次为每小时一次。');
        await collections.documents.updateOne({ _id: misplaced.id, ownerId: ownerA }, { $set: { categoryId: selectedCategory } });
        const fullOtherKb = await call('/api/search', { cookie: cookieA, value: { knowledgeBaseIds: [otherOwnedKb], query: '监测频次', topK: 20 } });
        assert.equal(fullOtherKb.response.status, 200, fullOtherKb.text);
        assert.equal(fullOtherKb.data.scope.documents, 1);
        assert.equal(fullOtherKb.data.routing.includedUnclassifiedDocuments, 1);
        assert.ok(fullOtherKb.data.results.some((item: Evidence) => item.documentId === misplaced.id), 'Full KB authorization treats foreign-KB category references as unclassified');
        const misplacedEvidence = (fullOtherKb.data.results as Evidence[]).find(item => item.documentId === misplaced.id)!;
        const unrestrictedToken = await createToken({ knowledgeBaseIds: [kb] });
        const categoryToken = await createToken({ knowledgeBaseIds: [kb], categoryIds: [selectedCategory], includeDescendants: false });
        const fileToken = await createToken({ knowledgeBaseIds: [kb], documentIds: [unclassified.id] });
        const pairedCategoryToken = await createToken({ knowledgeBaseIds: [kb, otherOwnedKb], categoryIds: [selectedCategory], includeDescendants: false });
        nextRoutingOutput = JSON.stringify({ categoryIds: [selectedCategory] });
        const pairedOnly = await call('/v1/search', { token: pairedCategoryToken, value: { query: '监测频次', topK: 20 } });
        assert.equal(pairedOnly.response.status, 200, pairedOnly.text);
        assert.equal(pairedOnly.data.scope.documents, 1);
        assert.equal(pairedOnly.data.routing.includedUnclassifiedDocuments ?? 0, 0);
        assert.ok(pairedOnly.data.results.length && pairedOnly.data.results.every((item: Evidence) => item.documentId === selected.id));
        assert.ok(!pairedOnly.text.includes('CROSS_KB_DAMAGED_SENTINEL'));
        const pairedDirectory = await call('/v1/sources', { token: pairedCategoryToken });
        assert.deepEqual(pairedDirectory.data.documents.map((item: { id: string }) => item.id), [selected.id]);
        assert.equal((await call(`/v1/evidence/${encodeURIComponent(misplacedEvidence.id)}`, { token: pairedCategoryToken })).response.status, 404);
        nextRoutingOutput = JSON.stringify({ categoryIds: [selectedCategory] });
        const external = await call('/v1/search', { token: unrestrictedToken, value: { query: '监测频次', topK: 20 } });
        assert.equal(external.response.status, 200, external.text);
        assert.deepEqual(new Set(external.data.results.map((item: Evidence) => item.documentId)), new Set([...expectedDefault, selected.id]));
        nextRoutingOutput = JSON.stringify({ categoryIds: [selectedCategory] });
        const categoryOnly = await call('/v1/search', { token: categoryToken, value: { query: '监测频次', topK: 20 } });
        assert.equal(categoryOnly.response.status, 200, categoryOnly.text);
        assert.equal(categoryOnly.data.scope.documents, 1);
        assert.equal(categoryOnly.data.routing.includedUnclassifiedDocuments ?? 0, 0);
        assert.ok(categoryOnly.data.results.length && categoryOnly.data.results.every((item: Evidence) => item.documentId === selected.id));

        const beforeChecks = evidenceChecks;
        const beforeRetry = routingRequests;
        routingReplies.push(' ', JSON.stringify({ categoryIds: [selectedCategory] }));
        const recovered = await call('/v1/search', { token: categoryToken, value: { query: '监测频次', topK: 20 } });
        assert.equal(recovered.response.status, 200, recovered.text);
        assert.equal(routingRequests - beforeRetry, 2);
        assert.deepEqual(new Set(recovered.data.results.map((item: Evidence) => item.documentId)), new Set([selected.id]));
        assert.equal(recovered.data.evidenceStatus, 'supported');
        assert.ok(evidenceChecks > beforeChecks);

        const beforeFallback = evidenceChecks;
        routingReplies.push('not JSON', '{"categoryIds":null}');
        const narrow = await call('/v1/search', { token: unrestrictedToken, value: { query: '监测频次', topK: 20 } });
        assert.equal(narrow.response.status, 200, narrow.text);
        assert.equal(narrow.data.routing.fallbackToUnclassified, true);
        assert.deepEqual(new Set(narrow.data.results.map((item: Evidence) => item.documentId)), expectedDefault);
        assert.equal(narrow.data.evidenceStatus, 'supported');
        assert.ok(evidenceChecks > beforeFallback);

        routingReplies.push('not JSON', '{"categoryIds":null}');
        const unsupportedFallback = await call('/v1/search', { token: unrestrictedToken, value: { query: '监测频次 unrelated sentinel', topK: 20 } });
        assert.equal(unsupportedFallback.response.status, 200, unsupportedFallback.text);
        assert.equal(unsupportedFallback.data.routing.fallbackToUnclassified, true);
        assert.equal(unsupportedFallback.data.evidenceStatus, 'insufficient');
        assert.deepEqual(unsupportedFallback.data.results, []);

        routingReplies.push('not JSON', '{"categoryIds":null}');
        const narrowedDenial = await call('/v1/search', { token: categoryToken, value: { query: '监测频次', topK: 20 } });
        assert.equal(narrowedDenial.response.status, 502, narrowedDenial.text);
        assert.equal(narrowedDenial.data.code, 'CATEGORY_ROUTING_INVALID');
        const fileOnly = await call('/v1/search', { token: fileToken, value: { query: '监测频次', topK: 20 } });
        assert.equal(fileOnly.response.status, 200, fileOnly.text);
        assert.equal(fileOnly.data.scope.documents, 1);
        assert.ok(fileOnly.data.results.length && fileOnly.data.results.every((item: Evidence) => item.documentId === unclassified.id));
        const escaped = await call('/v1/search', { token: categoryToken, value: { query: '监测频次', documentIds: [unclassified.id, orphan.id, foreign.id] } });
        assert.equal(escaped.response.status, 200, escaped.text);
        assert.equal(escaped.data.scope.documents, 0);
        assert.deepEqual(escaped.data.results, []);

        const defaultEvidence = (combined.data.results as Evidence[]).find(item => item.documentId === unclassified.id)!;
        assert.equal((await call(`/v1/evidence/${encodeURIComponent(defaultEvidence.id)}`, { token: categoryToken })).response.status, 404);
        const allowedDefaultEvidence = await call(`/v1/evidence/${encodeURIComponent(defaultEvidence.id)}`, { token: fileToken });
        assert.equal(allowedDefaultEvidence.response.status, 200, allowedDefaultEvidence.text);
        assert.ok(allowedDefaultEvidence.data.text.includes('DEFAULT_UNCLASSIFIED_SENTINEL'));
        const account = await collections.users.findOne({ _id: ownerA });
        assert.ok(account?.settings.chatModel);
        await collections.users.updateOne({ _id: ownerA }, { $set: { 'settings.chatModel': null } });
        try {
          const degraded = await call('/v1/search', { token: unrestrictedToken, value: { query: '监测频次', topK: 20 } });
          assert.equal(degraded.response.status, 200, degraded.text);
          assert.equal(degraded.data.degraded, true);
          assert.equal(degraded.data.routing.fallbackToUnclassified, true);
          assert.equal(degraded.data.scope.documents, 2);
          assert.deepEqual(new Set(degraded.data.results.map((item: Evidence) => item.documentId)), expectedDefault);
          const deniedFallback = await call('/v1/search', { token: categoryToken, value: { query: '监测频次', topK: 20 } });
          assert.ok(deniedFallback.response.status >= 400, 'A category-only token cannot use the knowledge-base defaults when routing is unavailable');
        } finally {
          await collections.users.updateOne({ _id: ownerA }, { $set: { 'settings.chatModel': account.settings.chatModel } });
        }

        const mcp = await connectMcp(unrestrictedToken);
        nextRoutingOutput = JSON.stringify({ categoryIds: [selectedCategory] });
        const remote = structured(await mcp.callTool({ name: 'search', arguments: { query: '监测频次', topK: 20 } })) as unknown as SearchResponse;
        assert.deepEqual(new Set(remote.results.map(item => item.documentId)), new Set([...expectedDefault, selected.id]));
        const restrictedMcp = await connectMcp(pairedCategoryToken);
        nextRoutingOutput = JSON.stringify({ categoryIds: [selectedCategory] });
        const restricted = structured(await restrictedMcp.callTool({ name: 'search', arguments: { query: '监测频次', topK: 20 } })) as unknown as SearchResponse;
        assert.ok(restricted.results.length && restricted.results.every(item => item.documentId === selected.id));
        const restrictedDirectory = structured(await restrictedMcp.callTool({ name: 'list_sources', arguments: {} }));
        assert.deepEqual((restrictedDirectory.documents as Array<{ id: string }>).map(item => item.id), [selected.id]);
        assert.equal((await restrictedMcp.callTool({ name: 'fetch_evidence', arguments: { evidenceId: defaultEvidence.id } })).isError, true);
        assert.equal((await restrictedMcp.callTool({ name: 'fetch_evidence', arguments: { evidenceId: misplacedEvidence.id } })).isError, true);
        const fileMcp = await connectMcp(fileToken);
        const oneFile = structured(await fileMcp.callTool({ name: 'search', arguments: { query: '监测频次', topK: 20 } })) as unknown as SearchResponse;
        assert.ok(oneFile.results.length && oneFile.results.every(item => item.documentId === unclassified.id));
        const onlyFileDirectory = structured(await fileMcp.callTool({ name: 'list_sources', arguments: {} }));
        assert.deepEqual((onlyFileDirectory.documents as Array<{ id: string }>).map(item => item.id), [unclassified.id]);
        const defaultSource = structured(await fileMcp.callTool({ name: 'fetch_evidence', arguments: { evidenceId: defaultEvidence.id } }));
        assert.ok((defaultSource.text as string).includes('DEFAULT_UNCLASSIFIED_SENTINEL'));
        assert.ok(!JSON.stringify(remote).includes('FOREIGN_DEFAULT_SENTINEL'));
      } finally {
        routingReplies.length = 0;
        nextRoutingOutput = savedRouting;
        await localClient?.close();
        for (const temporary of temporaryBases.reverse()) {
          const removed = await call(`/api/knowledge-bases/${temporary.id}`, { cookie: temporary.cookie, method: 'DELETE' });
          assert.equal(removed.response.status, 204, removed.text);
        }
      }
    });

    await t.test('category metadata is mandatory and automatic routing narrows before vector recall', async () => {
      const tags = { useCase: '企业废气监测资料', exampleQuestions: ['监测哪些指标？', '多久监测一次？', '适用哪些条件？'] };
      for (const routingTags of [undefined, { ...tags, useCase: ' ' }, { ...tags, exampleQuestions: ['一', '二'] },
        { ...tags, exampleQuestions: ['一', '一', '二'] }]) {
        const invalid = await call(`/api/knowledge-bases/${kbA.id}/categories`, { cookie: cookieA, value: { name: '无效分类', ...(routingTags && { routingTags }) } });
        assert.equal(invalid.response.status, 400, invalid.text);
      }
      const found = await call('/api/search', { cookie: cookieA, value: { knowledgeBaseIds: [kbA.id, kbB.id], query: 'PM2.5 日平均' } });
      assert.equal(found.response.status, 200, found.text);
      assert.deepEqual(new Set(found.data.routing.selectedCategories.map((item: { id: string }) => item.id)), new Set([air, child]));
      assert.equal(found.data.scope.documents, 2);
      assert.ok(found.data.results.every((item: Evidence) => [airDoc.id, tableDoc.id].includes(item.documentId)));
      assert.equal(routingInputs.at(-1)!.candidates.length, 3);
      assert.ok(routingInputs.at(-1)!.candidates.every(candidate => candidate.knowledgeBaseId === kbA.id && candidate.routingTags));

      const before = embeddingRequests;
      for (const output of ['not JSON', JSON.stringify({ categoryIds: [water, water] }), JSON.stringify({ categoryIds: Array(11).fill(air) }), JSON.stringify({ categoryIds: [randomUUID()] })]) {
        routingReplies.push(output, output);
        const invalid = await call('/api/search', { cookie: cookieA, value: { knowledgeBaseIds: [kbA.id], query: '监测' } });
        routingReplies.length = 0;
        assert.equal(invalid.response.status, 502, invalid.text);
        assert.equal(invalid.data.code, 'CATEGORY_ROUTING_INVALID');
      }
      nextRoutingOutput = '{"categoryIds":[]}';
      const noMatch = await call('/api/search', { cookie: cookieA, value: { knowledgeBaseIds: [kbA.id], query: '完全无关的问题' } });
      assert.equal(noMatch.response.status, 200, noMatch.text);
      assert.equal(noMatch.data.results.length, 0);
      assert.equal(noMatch.data.scope.documents, 0);
      assert.equal(embeddingRequests, before, 'Invalid/no-match routing must not fall back to global vector search');
      const small = await call('/api/search', { cookie: cookieA, value: { knowledgeBaseIds: [kbA.id], query: '监测', maxTokens: 256 } });
      assert.equal(small.data.code, 'RESPONSE_BUDGET_TOO_SMALL');

      nextRoutingOutput = JSON.stringify({ categoryIds: [air] });
      const parentOnly = await call('/api/search', { cookie: cookieA, value: { knowledgeBaseIds: [kbA.id], categoryIds: [air], query: '监测' } });
      assert.equal(parentOnly.data.scope.documents, 1, 'Router-selected parents do not silently expand into additional categories');
      assert.ok(parentOnly.data.results.every((item: Evidence) => item.documentId === airDoc.id));

      const old = await collections.categories.findOne({ _id: air, ownerId: ownerA });
      await collections.categories.updateOne({ _id: air, ownerId: ownerA }, { $unset: { routingTags: '' } });
      try {
        const legacy = await call('/api/search', { cookie: cookieA, value: { knowledgeBaseIds: [kbA.id], categoryIds: [air], query: '监测' } });
        assert.equal(legacy.response.status, 400, legacy.text);
        assert.equal(legacy.data.code, 'CATEGORY_ROUTING_TAGS_REQUIRED');
        const manual = await call('/api/search', { cookie: cookieA, value: { knowledgeBaseIds: [kbA.id], categoryIds: [air], query: '监测', routingMode: 'manual' } });
        assert.equal(manual.response.status, 400, manual.text);
      } finally { await collections.categories.updateOne({ _id: air, ownerId: ownerA }, { $set: { routingTags: old!.routingTags } }); }

      await collections.documents.updateOne({ _id: waterDoc.id, ownerId: ownerA }, { $set: { categoryId: null } });
      try {
        const unclassified = await call('/api/search', { cookie: cookieA, value: { knowledgeBaseIds: [kbA.id], documentIds: [waterDoc.id], query: '水处理' } });
        assert.equal(unclassified.response.status, 200, unclassified.text);
        assert.equal(unclassified.data.scope.documents, 1);
        assert.ok(unclassified.data.results.some((item: Evidence) => item.documentId === waterDoc.id));
        assert.deepEqual(unclassified.data.routing.selectedCategories, []);
        const catalog = await call('/api/knowledge-bases', { cookie: cookieA });
        assert.equal(catalog.data.find((base: KnowledgeBase) => base.id === kbA.id).unclassifiedDocumentCount, 1);
      } finally {
        const repaired = await call(`/api/documents/${waterDoc.id}`, { method: 'PUT', cookie: cookieA, value: { categoryId: water } });
        assert.equal(repaired.response.status, 200, repaired.text);
      }
      const resumed = await call('/api/search', { cookie: cookieA, value: { knowledgeBaseIds: [kbA.id], query: '水处理' } });
      assert.equal(resumed.response.status, 200, resumed.text);
    });

    await t.test('automatic routing can narrow a corpus larger than the vector query file limit', async () => {
      const template = await collections.documents.findOne({ _id: waterDoc.id, ownerId: ownerA });
      assert.ok(template);
      const ids = Array.from({ length: 2000 }, () => randomUUID());
      await collections.documents.insertMany(ids.map(_id => ({ ...template, _id, uploadId: undefined })));
      try {
        const narrowed = await call('/api/search', { cookie: cookieA, value: { knowledgeBaseIds: [kbA.id], query: 'PM2.5 日平均' } });
        assert.equal(narrowed.response.status, 200, narrowed.text);
        assert.equal(narrowed.data.scope.documents, 2);
        const largeSelected = await call('/api/search', { cookie: cookieA, value: { knowledgeBaseIds: [kbA.id], query: '水处理 监测频次' } });
        assert.equal(largeSelected.response.status, 200, largeSelected.text);
        assert.equal(largeSelected.data.scope.documents, 2001, 'A routed category can include more than 1000 ready documents');
        assert.equal(largeSelected.data.retrievalMode, 'hybrid', `The vector channel must accept the entire routed category: ${JSON.stringify(largeSelected.data.warnings)}`);
        assert.equal(largeSelected.data.degraded, false, largeSelected.text);
        assert.ok(largeSelected.data.routing.selectedCategories.some((category: { id: string }) => category.id === water));
        assert.ok(largeSelected.data.results.some((item: Evidence) => item.documentId === waterDoc.id));
        assert.ok(largeSelected.data.results.every((item: Evidence) => item.documentId === waterDoc.id));
        const manual = await call('/api/search', { cookie: cookieA, value: { knowledgeBaseIds: [kbA.id], query: 'PM2.5', routingMode: 'manual' } });
        assert.equal(manual.response.status, 400);
      } finally { await collections.documents.deleteMany({ ownerId: ownerA, _id: { $in: ids } }); }
    });

    await t.test('disconnecting a retrieval request cancels the upstream category-routing call', async () => {
      const started = new Promise<void>(resolve => { onRoutingStarted = resolve; });
      const closed = new Promise<void>(resolve => { onRoutingClosed = resolve; });
      const controller = new AbortController();
      const before = embeddingRequests;
      holdRouting = true;
      try {
        const pending = fetch(`${base}/api/search`, { dispatcher, method: 'POST', signal: controller.signal,
          headers: { cookie: cookieA, 'content-type': 'application/json' }, body: JSON.stringify({ knowledgeBaseIds: [kbA.id], query: '监测' }) });
        const rejected = assert.rejects(pending);
        await Promise.race([started, new Promise((_, reject) => setTimeout(() => reject(new Error('Router did not start')), 5000).unref())]);
        controller.abort();
        await rejected;
        await Promise.race([closed, new Promise((_, reject) => setTimeout(() => reject(new Error('Router was not cancelled')), 5000).unref())]);
        assert.equal(embeddingRequests, before);
      } finally { controller.abort(); holdRouting = false; onRoutingStarted = undefined; onRoutingClosed = undefined; }
    });

    await t.test('a replacement login stops in-flight chat retrieval and rejects the old browser without affecting another account', async () => {
      const started = new Promise<void>(resolve => { onRoutingStarted = resolve; });
      const closed = new Promise<void>(resolve => { onRoutingClosed = resolve; });
      const oldCookie = cookieA;
      const message = '登录替换取消检索验收';
      const before = embeddingRequests;
      const controller = new AbortController();
      holdRouting = true;
      try {
        const response = await fetch(`${base}/api/chat`, { dispatcher, method: 'POST', signal: controller.signal,
          headers: { cookie: oldCookie, 'content-type': 'application/json' },
          body: JSON.stringify({ message, scope: { knowledgeBaseIds: [kbA.id] } }) });
        assert.equal(response.status, 200);
        const body = response.text();
        await Promise.race([started, new Promise((_, reject) => setTimeout(() => reject(new Error('Router did not start')), 5000).unref())]);
        const login = await call('/api/auth/login', { value: { email: `app-a-${suffix}@example.test`, password } });
        assert.equal(login.response.status, 200);
        cookieA = login.response.headers.get('set-cookie')!.split(';')[0];
        await Promise.race([closed, new Promise((_, reject) => setTimeout(() => reject(new Error('Replaced session did not stop the model request')), 5000).unref())]);
        const text = await body;
        assert.match(text, /"code":"SESSION_REPLACED"/);
        assert.equal(embeddingRequests, before);
        const denied = await call('/api/settings', { cookie: oldCookie });
        assert.equal(denied.response.status, 401);
        assert.equal(denied.data.code, 'SESSION_REPLACED');
        assert.equal((await call('/api/settings', { cookie: cookieA })).response.status, 200);
        assert.equal((await call('/api/settings', { cookie: cookieB })).response.status, 200);
        const conversation = await collections.conversations.findOne({ ownerId: ownerA, title: message });
        assert.ok(conversation);
        assert.equal(conversation.generating, undefined);
      } finally {
        controller.abort(); holdRouting = false; onRoutingStarted = undefined; onRoutingClosed = undefined;
        await collections.conversations.deleteMany({ ownerId: ownerA, title: message });
      }
    });

    await t.test('chat SSE returns evidence, streams the configured LLM and persists only in its owner account', async () => {
      const chat = await call('/api/chat', { cookie: cookieA, value: { message: 'PM2.5 日平均限值是多少？', scope: { knowledgeBaseIds: [kbA.id] } } });
      assert.equal(chat.response.status, 200, chat.text);
      assert.match(chat.response.headers.get('cache-control')!, /no-store/, 'Chat evidence and generated answers must never be stored by caches');
      assert.equal(chatRequests, 1);
      const events = chat.text.split(/\n\n/).filter(item => item.startsWith('event:')).map(item => {
        const lines = item.split('\n');
        return { event: lines[0].slice(7), data: JSON.parse(lines.find(line => line.startsWith('data: '))!.slice(6)) };
      });
      assert.deepEqual(events.filter(item => ['meta', 'sources', 'done'].includes(item.event)).map(item => item.event), ['meta', 'sources', 'done']);
      assert.ok(events.filter(item => item.event === 'delta').map(item => item.data.text).join('').includes('75'));
      const retrievalTimings = events.find(item => item.event === 'sources')!.data.timings;
      for (const field of ['routingMs', 'lexicalMs', 'semanticMs', 'evidenceMs']) {
        assert.ok(Number.isFinite(retrievalTimings[field]) && retrievalTimings[field] >= 0, field);
      }
      const chatTimings = events.find(item => item.event === 'done')!.data.timings;
      for (const field of ['retrievalMs', 'firstTokenMs', 'generationMs', 'totalMs']) {
        assert.ok(Number.isFinite(chatTimings[field]) && chatTimings[field] >= 0, field);
      }
      assert.ok(chatTimings.totalMs >= chatTimings.firstTokenMs);
      assert.ok(chatTimings.totalMs >= chatTimings.retrievalMs);
      const conversationId = events.find(item => item.event === 'meta')!.data.conversationId;
      const conversation = await call(`/api/conversations/${conversationId}`, { cookie: cookieA });
      assert.equal(conversation.response.status, 200, conversation.text);
      assert.equal(conversation.data.messages.length, 2);
      assert.equal(conversation.data.messages[1].status, 'complete');
      assert.ok(conversation.data.messages[1].sources.length);
      assert.equal((await call(`/api/conversations/${conversationId}`, { cookie: cookieB })).response.status, 404);
      assert.equal((await call('/api/conversations', { cookie: cookieB })).data.length, 0);
    });

    await t.test('scoped API tokens work through both REST routes and cannot escape selected files', async () => {
      const created = await call('/api/tokens', { cookie: cookieA, value: { name: '大气资料', scope: { knowledgeBaseIds: [kbA.id], categoryIds: [air] } } });
      assert.equal(created.response.status, 201, created.text);
      airToken = created.data.token;
      airTokenId = created.data.id;
      const waterCreated = await call('/api/tokens', { cookie: cookieA, value: { name: '水资料', scope: { knowledgeBaseIds: [kbA.id], categoryIds: [water] } } });
      waterToken = waterCreated.data.token;
      assert.ok(airToken.startsWith('lf_'));
      const listed = await call('/api/tokens', { cookie: cookieA });
      assert.ok(!listed.text.includes(airToken));
      assert.ok(!listed.text.includes('"hash"'));
      assert.equal((await call('/api/tokens', { cookie: cookieB })).data.length, 0);
      assert.equal((await call('/v1/search', { cookie: cookieA, value: { query: 'PM2.5' } })).response.status, 401);
      assert.equal((await call('/api/providers', { token: airToken })).response.status, 401);
      assert.equal((await call(`/api/evidence/${encodeURIComponent(tableEvidence.id)}/preview`, { token: airToken })).response.status, 401);
      const noExternalPreview = await call(`/v1/evidence/${encodeURIComponent(tableEvidence.id)}/preview`, { token: airToken });
      assert.equal(noExternalPreview.response.status, 404, 'An unknown retrieval endpoint must not fall through to the application HTML');
      assert.equal(noExternalPreview.data.code, 'NOT_FOUND');
      assert.ok(!noExternalPreview.text.includes('imageBase64'));
      for (const route of ['/v1/search', '/api/v1/search']) {
        const found = await call(route, { token: airToken, value: { query: 'PM2.5 日平均' } });
        assert.equal(found.response.status, 200, found.text);
        assert.ok(found.data.results.some((item: Evidence) => item.documentId === tableDoc.id && item.text.includes('75')));
        assert.ok(!found.text.includes('PRIVATE_SENTINEL'));
      }
      const sources = await call('/v1/sources', { token: airToken });
      assert.deepEqual(new Set(sources.data.documents.map((item: { id: string }) => item.id)), new Set([airDoc.id, tableDoc.id]));
      assert.equal((await call('/api/v1/sources', { token: airToken })).response.status, 200);
      const escaped = await call('/v1/search', { token: airToken, value: { query: '水处理 监测频次', knowledgeBaseIds: [kbA.id, kbB.id], categoryIds: [water], documentIds: [waterDoc.id, foreignDoc.id] } });
      assert.equal(escaped.response.status, 200, escaped.text);
      assert.equal(escaped.data.results.length, 0);
      assert.equal((await call('/v1/search', { token: airToken, value: { query: 'PM2.5', routingMode: 'manual' } })).response.status, 400);
      const evidence = await call(`/v1/evidence/${encodeURIComponent(tableEvidence.id)}`, { token: airToken });
      assert.equal(evidence.response.status, 200, evidence.text);
      assert.match(evidence.data.text, /75/);
      assert.equal((await call(`/v1/evidence/${encodeURIComponent(tableEvidence.id)}`, { token: waterToken })).response.status, 404);
      assert.equal((await call(`/v1/evidence/${encodeURIComponent(waterEvidence.id)}`, { token: airToken })).response.status, 404);
    });

    await t.test('shared remote endpoints authenticate every method and keep account evidence out of caches', async () => {
      const createdB = await call('/api/tokens', { cookie: cookieB, value: { name: 'Account B only', scope: { knowledgeBaseIds: [kbB.id] } } });
      assert.equal(createdB.response.status, 201, createdB.text);
      const foreignToken = createdB.data.token as string;
      const stored = await collections.tokens.findOne({ _id: createdB.data.id });
      assert.ok(stored?.hash);
      assert.ok(!JSON.stringify(stored).includes(foreignToken), 'Only the credential hash is stored');
      const forbiddenScope = await call('/api/tokens', { cookie: cookieA, value: { name: 'Foreign KB', scope: { knowledgeBaseIds: [kbB.id] } } });
      assert.equal(forbiddenScope.response.status, 404);
      for (const route of ['/v1/sources', '/api/v1/sources']) {
        const accountA = await call(route, { token: airToken, cookie: cookieB });
        const accountB = await call(route, { token: foreignToken, cookie: cookieA });
        assert.equal(accountA.response.status, 200, accountA.text);
        assert.equal(accountB.response.status, 200, accountB.text);
        assert.deepEqual(new Set(accountA.data.documents.map((item: { id: string }) => item.id)), new Set([airDoc.id, tableDoc.id]));
        assert.deepEqual(accountB.data.documents.map((item: { id: string }) => item.id), [foreignDoc.id]);
        for (const result of [accountA, accountB, await call(route)]) {
          assert.equal(result.response.headers.get('cache-control'), 'no-store');
          assert.equal(result.response.headers.get('pragma'), 'no-cache');
          assert.match(result.response.headers.get('vary') ?? '', /Authorization/i);
        }
      }
      const evidence = await call(`/v1/evidence/${encodeURIComponent(tableEvidence.id)}`, { token: airToken });
      assert.equal(evidence.response.headers.get('cache-control'), 'no-store');
      for (const method of ['POST', 'GET', 'DELETE', 'OPTIONS']) {
        const missing = await call('/mcp', { method, cookie: cookieA, ...(method === 'POST' ? { value: { jsonrpc: '2.0', id: 1, method: 'tools/list' } } : {}) });
        assert.equal(missing.response.status, 401, `${method} cannot authenticate through a UI cookie`);
        assert.equal(missing.response.headers.get('www-authenticate'), 'Bearer realm="LoreFerry"');
        assert.equal(missing.response.headers.get('cache-control'), 'no-store');
      }
      const queryCredential = await call(`/mcp?access_token=${encodeURIComponent(airToken)}`, { method: 'POST', value: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
      assert.equal(queryCredential.response.status, 401, 'Credentials are accepted only in Authorization headers');
      const listed = await call('/mcp', { token: airToken, cookie: cookieB, value: { jsonrpc: '2.0', id: 1, method: 'tools/list' }, headers: { accept: 'application/json, text/event-stream' } });
      assert.equal(listed.response.status, 200, listed.text);
      assert.equal(listed.response.headers.get('cache-control'), 'no-store');
      assert.equal(listed.data.result.tools.length, 3);
      const unsupported = await call('/mcp', { method: 'GET', token: airToken });
      assert.equal(unsupported.response.status, 405);
      assert.equal(unsupported.response.headers.get('allow'), 'POST');
      for (const route of ['/v1', '/api/v1', '/v1/not-a-method', '/api/v1/not-a-method', '/mcp/not-a-method']) {
        const result = await call(route, { token: airToken });
        assert.equal(result.response.status, 404, result.text);
        assert.equal(result.data.code, 'NOT_FOUND');
        assert.equal(result.response.headers.get('cache-control'), 'no-store');
      }
      assert.equal((await call(`/api/tokens/${createdB.data.id}`, { cookie: cookieB, method: 'DELETE' })).response.status, 204);
    });

    await t.test('remote retrieval rejects hostile Origins and Host rebinding without trusting forwarded authority', async () => {
      for (const route of ['/mcp', '/v1/sources', '/api/v1/sources']) {
        const common = { token: airToken, ...(route === '/mcp' ? { value: { jsonrpc: '2.0', id: 1, method: 'tools/list' } } : {}) };
        const origin = await call(route, { ...common, origin: 'https://hostile.example' });
        assert.equal(origin.response.status, 403);
        assert.equal(origin.data.code, 'ORIGIN_REJECTED');
        assert.equal(origin.response.headers.get('cache-control'), 'no-store');
        const host = await call(route, { ...common, headers: { host: 'hostile.example', 'x-forwarded-host': new URL(config.publicUrl).host } });
        assert.equal(host.response.status, 403, host.text);
        assert.equal(host.data.code, 'HOST_REJECTED');
        assert.equal(host.response.headers.get('cache-control'), 'no-store');
      }
      const direct = await call('/v1/sources', { token: airToken, headers: { 'x-forwarded-host': 'hostile.example' } });
      assert.equal(direct.response.status, 200, direct.text);
      const publicAuthority = await call('/v1/sources', { token: airToken, headers: { host: new URL(config.publicUrl).host } });
      assert.equal(publicAuthority.response.status, 200, publicAuthority.text);
      const ipv6Loopback = await call('/v1/sources', { token: airToken, headers: { host: `[::1]:${new URL(base).port}` } });
      assert.equal(ipv6Loopback.response.status, 200, ipv6Loopback.text);
    });

    await t.test('MCP SDK connects and calls the same search, directory and evidence interfaces', async () => {
      mcpClient = new Client({ name: 'LoreFerry-integration-test', version: '1.0.0' }, { capabilities: {} });
      const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${airToken}` } },
        reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 100, maxReconnectionDelay: 100, reconnectionDelayGrowFactor: 1 },
      });
      await mcpClient.connect(transport, { timeout: 10_000 });
      const tools = await mcpClient.listTools();
      const manual = await mcpClient.callTool({ name: 'search', arguments: { query: 'PM2.5', routingMode: 'manual' } });
      assert.equal(manual.isError, true);
      assert.deepEqual(new Set(tools.tools.map(tool => tool.name)), new Set(['search', 'list_sources', 'fetch_evidence']));
      const sources = structured(await mcpClient.callTool({ name: 'list_sources', arguments: {} }));
      assert.deepEqual(new Set((sources.documents as Array<{ id: string }>).map(item => item.id)), new Set([airDoc.id, tableDoc.id]));
      const found = structured(await mcpClient.callTool({ name: 'search', arguments: { query: 'PM2.5 日平均限值' } })) as unknown as SearchResponse;
      assert.ok(found.results.some(item => item.text.includes('75')));
      const evidence = structured(await mcpClient.callTool({ name: 'fetch_evidence', arguments: { evidenceId: found.results.find(item => item.documentId === tableDoc.id)!.id } }));
      assert.match(evidence.text as string, /75/);
      const denied = await mcpClient.callTool({ name: 'fetch_evidence', arguments: { evidenceId: waterEvidence.id } });
      assert.equal(denied.isError, true);
      assert.ok(!JSON.stringify(denied).includes('WATER_PRIVATE_SENTINEL'));
      const outside = structured(await mcpClient.callTool({ name: 'search', arguments: { query: '水处理', categoryIds: [water], documentIds: [waterDoc.id] } })) as unknown as SearchResponse;
      assert.equal(outside.results.length, 0);
      assert.equal(chatRequests, 1, 'External retrieval must not generate a final answer');
      assert.ok(routingRequests > 0, 'REST and MCP retrieval use the account model for category routing');
      assert.ok(found.routing?.selectedCategories.length && found.routing.selectedCategories.length <= 10);
    });

    await t.test('the routing model cannot select a category outside the token scope', async () => {
      const before = routingRequests;
      nextRoutingOutput = JSON.stringify({ categoryIds: [water] });
      const rejected = await call('/v1/search', { token: airToken, value: { query: 'PM2.5' } });
      assert.equal(rejected.response.status, 502, rejected.text);
      assert.equal(rejected.data.code, 'CATEGORY_ROUTING_INVALID');
      assert.equal(routingRequests - before, 1);
      assert.ok(routingInputs.at(-1)!.candidates.every(candidate => [air, child].includes(candidate.id)));
      assert.ok(!JSON.stringify(routingInputs.at(-1)).includes(water));
    });

    await t.test('revoking a token stops subsequent REST and MCP requests', async () => {
      assert.equal((await call(`/api/tokens/${airTokenId}`, { method: 'DELETE', cookie: cookieB })).response.status, 404);
      assert.equal((await call(`/api/tokens/${airTokenId}`, { method: 'DELETE', cookie: cookieA })).response.status, 204);
      assert.equal((await call('/v1/sources', { token: airToken })).response.status, 401);
      assert.equal((await call('/api/v1/search', { token: airToken, value: { query: 'PM2.5' } })).response.status, 401);
      for (const method of ['POST', 'GET', 'DELETE']) {
        const revoked = await call('/mcp', { method, token: airToken, ...(method === 'POST' ? { value: { jsonrpc: '2.0', id: 1, method: 'tools/list' } } : {}) });
        assert.equal(revoked.response.status, 401);
        assert.equal(revoked.response.headers.get('cache-control'), 'no-store');
      }
      await assert.rejects(mcpClient!.listTools(undefined, { timeout: 5000 }));
      await assert.rejects(mcpClient!.callTool({ name: 'list_sources', arguments: {} }, undefined, { timeout: 5000 }));
      await mcpClient!.close();
      mcpClient = undefined;
    });

    await t.test('explicit embedding rebind rebuilds files and invalidates evidence from the former space', async () => {
      const invalid = await call(`/api/knowledge-bases/${kbA.id}/embedding-model`, { cookie: cookieB, value: { embeddingModel: { providerId: providerB.id, modelId: 'fixture-vector-alt' }, reindex: true } });
      assert.equal(invalid.response.status, 404, invalid.text);
      const oldRevision = tableDoc.revision!;
      const changed = await call(`/api/knowledge-bases/${kbA.id}/embedding-model`, { cookie: cookieA, value: { embeddingModel: { providerId: providerA.id, modelId: 'fixture-vector-alt' }, reindex: true } });
      assert.equal(changed.response.status, 202, changed.text);
      tableDoc = await ready(tableDoc.id, ownerA, oldRevision);
      await ready(airDoc.id, ownerA, airDoc.revision!);
      await ready(waterDoc.id, ownerA, waterDoc.revision!);
      const oldEvidence = await call(`/v1/evidence/${encodeURIComponent(waterEvidence.id)}`, { token: waterToken });
      assert.equal(oldEvidence.response.status, 404);
      const found = await call('/api/search', { cookie: cookieA, value: { knowledgeBaseIds: [kbA.id], categoryIds: [air], query: 'PM2.5 日平均' } });
      assert.equal(found.response.status, 200, found.text);
      assert.ok(found.data.results.some((item: Evidence) => item.documentId === tableDoc.id && item.text.includes('75')));
    });

    await t.test('Chinese-English translation recalls original evidence through REST and MCP within routed categories', async () => {
      const created = await call('/api/knowledge-bases', { cookie: cookieA, value: { name: '中英文检索验证' } });
      assert.equal(created.response.status, 201, created.text);
      const kb = created.data.id as string;
      const categories: string[] = [];
      for (const [name, useCase, exampleQuestions] of [
        ['英文许可', '查询英文废水排放许可证的有效期', ['许可证何时到期？', '废水许可有效期是多少？', '排污许可截止日是什么？']],
        ['Chinese permits', 'Chinese wastewater permit expiry records', ['When does the permit expire?', 'What is the expiry date?', 'Is the discharge permit valid?']],
      ] as const) {
        const category = await call(`/api/knowledge-bases/${kb}/categories`, { cookie: cookieA, value: { name, routingTags: { useCase, exampleQuestions } } });
        assert.equal(category.response.status, 201, category.text); categories.push(category.data.id);
      }
      const english = await upload(ownerA, cookieA, kb, categories[0], 'permit-en.md', '# Permit record\n\nThe wastewater discharge permit expires on 2029-06-30.');
      const chinese = await upload(ownerA, cookieA, kb, categories[1], '许可中文.md', '# 许可记录\n\n水处理排污许可证有效期至 2028-12-31。');
      const requests = [
        { query: '废水排放许可证何时到期？', queryTranslation: 'When does the wastewater discharge permit expire?', category: categories[0], document: english, expected: '2029-06-30' },
        { query: 'When does the wastewater discharge permit expire?', queryTranslation: '水处理排污许可证何时到期？', category: categories[1], document: chinese, expected: '2028-12-31' },
      ];
      const beforeChat = chatRequests;
      failQueryEmbeddings = true;
      try {
        for (const request of requests) {
          nextRoutingOutput = JSON.stringify({ categoryIds: [request.category], queryTranslation: request.queryTranslation });
          const found = await call('/api/search', { cookie: cookieA, value: { knowledgeBaseIds: [kb, kbB.id], query: request.query } });
          assert.equal(found.response.status, 200, found.text);
          assert.equal(found.data.query, request.query);
          assert.equal(found.data.retrievalMode, 'lexical', 'Cross-language lexical recall must succeed without vectors');
          assert.deepEqual(found.data.routing.selectedCategories.map((item: { id: string }) => item.id), [request.category]);
          assert.ok(found.data.results.some((item: Evidence) => item.documentId === request.document.id && item.text.includes(request.expected) && item.methods.includes('KEYWORD')), found.text);
          assert.ok(found.data.results.every((item: Evidence) => item.documentId === request.document.id));
          assert.ok(!found.text.includes('FOREIGN_PRIVATE_SENTINEL'));
          assert.ok(routingInputs.at(-1)!.candidates.every(candidate => candidate.knowledgeBaseId === kb));
        }
        const token = await call('/api/tokens', { cookie: cookieA, value: { name: 'English permit', scope: { knowledgeBaseIds: [kb], categoryIds: [categories[0]] } } });
        assert.equal(token.response.status, 201, token.text);
        mcpClient = new Client({ name: 'LoreFerry-bilingual-test', version: '1.0.0' }, { capabilities: {} });
        await mcpClient.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
          requestInit: { headers: { authorization: `Bearer ${token.data.token}` } },
          reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 100, maxReconnectionDelay: 100, reconnectionDelayGrowFactor: 1 },
        }), { timeout: 10_000 });
        nextRoutingOutput = JSON.stringify({ categoryIds: [categories[0]], queryTranslation: requests[0].queryTranslation });
        const found = structured(await mcpClient.callTool({ name: 'search', arguments: { query: requests[0].query } })) as unknown as SearchResponse;
        assert.equal(found.retrievalMode, 'lexical');
        assert.ok(found.results.length && found.results.every(item => item.documentId === english.id));
        assert.ok(found.results.some(item => item.text.includes('2029-06-30')));
        assert.deepEqual(routingInputs.at(-1)!.candidates.map(candidate => candidate.id), [categories[0]]);
        nextRoutingOutput = JSON.stringify({ categoryIds: [categories[1]], queryTranslation: requests[1].queryTranslation });
        const escape = await mcpClient.callTool({ name: 'search', arguments: { query: requests[1].query } });
        assert.equal(escape.isError, true, 'Translation cannot expand the token category boundary');
        assert.equal(chatRequests, beforeChat, 'Bilingual external retrieval must not generate an answer');
      } finally { failQueryEmbeddings = false; nextRoutingOutput = null; await mcpClient?.close(); mcpClient = undefined; }
    });

    await t.test('English chat and elliptical follow-up keep original user language and contextual retrieval', async () => {
      const question = 'What is the PM2.5 daily average limit?';
      nextRoutingOutput = JSON.stringify({ categoryIds: [child], queryTranslation: 'PM2.5 日平均限值是多少？' });
      const chat = await call('/api/chat', { cookie: cookieA, value: { message: question, scope: { knowledgeBaseIds: [kbA.id] } } });
      assert.equal(chat.response.status, 200, chat.text);
      assert.ok(chat.text.includes('the PM2.5 daily average limit is 75'), chat.text);
      assert.equal(answerInputs.at(-1)!.at(-1)!.content, question);
      assert.match(answerInputs.at(-1)![0].content, /英文问题用英文回答/);
      assert.equal(routingInputs.at(-1)!.query, question);
      const meta = /event: meta\ndata: ([^\n]+)/.exec(chat.text);
      assert.ok(meta);
      const conversationId = JSON.parse(meta[1]).conversationId;
      nextRoutingOutput = JSON.stringify({ categoryIds: [child] });
      const followUp = await call('/api/chat', { cookie: cookieA, value: { message: 'And its units?', conversationId, scope: { knowledgeBaseIds: [kbA.id] } } });
      assert.equal(followUp.response.status, 200, followUp.text);
      assert.ok(followUp.text.includes('event: done'), followUp.text);
      assert.ok(routingInputs.at(-1)!.query.includes(question));
      assert.ok(routingInputs.at(-1)!.query.includes('And its units?'));
      assert.equal(answerInputs.at(-1)!.at(-1)!.content, 'And its units?');
    });
  } finally {
    const cleanupErrors: unknown[] = [];
    const cleanup = async (action: () => Promise<unknown>) => {
      try { await action(); } catch (error) { cleanupErrors.push(error); }
    };
    await cleanup(async () => mcpClient?.close());
    await cleanup(async () => instance?.engine.shutdown());
    // Every cleanup target is generated by this test; shared parser vectors require owner AND document identity.
    const records = await collections.documents.find({ ownerId: { $in: [ownerA, ownerB].filter(Boolean) } }).toArray().catch(() => []);
    for (const record of records) {
      if (!ownedDocuments.has(record.ownerId)) ownedDocuments.set(record.ownerId, new Set());
      ownedDocuments.get(record.ownerId)!.add(record._id);
    }
    for (const [ownerId, ids] of ownedDocuments) for (const documentId of ids) await cleanup(async () => {
      const response = await fetch(`${config.parserUrl}/vectors/delete`, { dispatcher, method: 'POST', headers: { authorization: `Bearer ${config.internalToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ ownerId, documentId }) });
      assert.equal(response.status, 200);
      await response.body?.cancel();
    });
    await cleanup(() => cleanupTestVectorSpaces([ownerA, ownerB].filter(Boolean), config));
    for (const index of [`${config.lexicalPrefix}_documents`, `${config.lexicalPrefix}_chunks`]) await cleanup(async () => {
      const response = await fetch(`${config.meiliUrl}/indexes/${index}`, { dispatcher, method: 'DELETE', headers: { authorization: `Bearer ${config.meiliKey}` } });
      if (response.status === 404) { await response.body?.cancel(); return; }
      assert.equal(response.status, 202);
      const task = await response.json() as { taskUid: number };
      let removed = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        const result = await fetch(`${config.meiliUrl}/tasks/${task.taskUid}`, { dispatcher, headers: { authorization: `Bearer ${config.meiliKey}` } });
        const state = await result.json() as { status: string };
        if (state.status === 'succeeded') { removed = true; break; }
        assert.notEqual(state.status, 'failed');
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.ok(removed, 'Temporary search index deletion timed out');
    });
    await cleanup(() => database.dropDatabase());
    await cleanup(() => mongo.close());
    await cleanup(async () => {
      assert.equal(config.dataDirectory, environment.DATA_DIRECTORY);
      await rm(config.dataDirectory, { recursive: true, force: true });
    });
    await cleanup(() => dispatcher.destroy());
    for (const { server, sockets, port } of servers.reverse()) await cleanup(async () => {
      const closed = once(server, 'close');
      server.close();
      for (const socket of sockets) socket.destroy();
      await closed;
      const check = createTCPServer();
      check.listen(port, '127.0.0.1');
      await once(check, 'listening');
      await new Promise<void>(resolve => check.close(() => resolve()));
    });
    if (cleanupErrors.length) throw new AggregateError(cleanupErrors, 'Temporary application test resources could not all be cleaned');
  }
});
