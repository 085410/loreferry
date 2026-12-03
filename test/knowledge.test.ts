import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { createServer as createTCPServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { stat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { digitalPdf, simpleDigitalPdf, scannedPdf } from './support/pdfFixtures.ts';
import type { DocumentRecord, KnowledgeBaseRecord, ProviderRecord } from '../src/server/db.ts';
import type { Provider } from '../src/shared/types.ts';
import type { KnowledgeChunk, KnowledgeManifest } from '../src/core/manifest.ts';
import { cleanupTestVectorSpaces } from './support/vectorCleanup.ts';

const suffix = randomUUID().replace(/-/g, '');
process.env.MONGO_DATABASE = `loreferry_test_${suffix}`;
process.env.LEXICAL_INDEX_PREFIX = `loreferry_test_${suffix}`;
process.env.DATA_DIRECTORY = path.resolve(`data/test-${suffix}`);
process.env.LOREFERRY_ALLOW_PRIVATE_PROVIDERS = 'true';

const { computeKnowledgeFingerprint, intersectDocumentScopes, createKnowledgeEngine, publicProvider } = await import('../src/server/knowledge.ts');
const { AppError, encrypt } = await import('../src/server/security.ts');
const { config } = await import('../src/server/config.ts');
const { collections, connectDatabase, database, mongo } = await import('../src/server/db.ts');

const providerFixture: Provider = { id: 'provider', kind: 'openai', name: 'Test', baseUrl: 'https://example.com/v1/', hasKey: true,
  models: [{ id: 'vector', kind: 'embedding', source: 'manual', dimensions: 3 }], createdAt: '', updatedAt: '' };

test('vector fingerprint excludes credentials and detects changes to endpoint/model/dimensions', () => {
  const fingerprint = computeKnowledgeFingerprint(providerFixture, 'vector');
  assert.equal(fingerprint, computeKnowledgeFingerprint({ ...providerFixture, hasKey: false, name: 'Renamed', baseUrl: 'https://EXAMPLE.com/v1' }, 'vector'));
  assert.notEqual(fingerprint, computeKnowledgeFingerprint({ ...providerFixture, baseUrl: 'https://other.example.com/v1' }, 'vector'));
  assert.notEqual(fingerprint, computeKnowledgeFingerprint(providerFixture, 'vector-other'));
  assert.notEqual(fingerprint, computeKnowledgeFingerprint({ ...providerFixture, models: [{ ...providerFixture.models[0], dimensions: 4 }] }, 'vector'));
});

test('token scope is a document-set intersection, including explicitly empty restrictions', () => {
  const a = { _id: 'a' } as DocumentRecord;
  const b = { _id: 'b' } as DocumentRecord;
  const c = { _id: 'c' } as DocumentRecord;
  assert.deepEqual(intersectDocumentScopes([a, b], [b, c]), [b]);
  assert.deepEqual(intersectDocumentScopes([a, b], []), []);
  assert.deepEqual(intersectDocumentScopes([a, b]), [a, b]);
});

test('independent knowledge lifecycle with real MongoDB, Meilisearch and pgvector', {
  skip: process.env.LOREFERRY_INTEGRATION_TESTS !== 'true', timeout: 120000,
}, async (t) => {
  const ownerA = `test-a-${suffix}`;
  const ownerB = `test-b-${suffix}`;
  const kbA = randomUUID();
  const kbB = randomUUID();
  const air = randomUUID();
  const child = randomUUID();
  const water = randomUUID();
  const secretCategory = randomUUID();
  const time = new Date().toISOString();
  const allDocumentIds = new Set<string>();
  let failIndex = false;
  let selectedCategories: string[] | null = null;
  let routingTranslation: string | undefined;
  let routingCalls = 0;
  let indexingRequests = 0;
  const routingCatalogs: Array<{ id: string }[]> = [];
  let holdIndex: Promise<void> | null = null;
  const indexControl: { release?: () => void } = {};
  let queryEmbeddingHook: ((body: { input: string[]; model: string }, response: ServerResponse) => Promise<void>) | null = null;
  const server = createServer(async (request, response) => {
    try {
      const parts: Buffer[] = [];
      for await (const part of request) parts.push(Buffer.from(part));
      const body = JSON.parse(Buffer.concat(parts).toString('utf8')) as { input: string[]; model: string };
      assert.equal(request.headers.authorization, 'Bearer integration-key');
      if (request.url?.endsWith('/chat/completions')) {
        const input = body as unknown as { messages: { content: string }[] };
        const plan = JSON.parse(input.messages[1].content) as { candidates?: { id: string }[]; passages?: { index: number }[] };
        let content;
        if (plan.passages) {
          content = plan.passages.map(({ index }) => index);
        } else {
          const candidates = plan.candidates ?? [];
          routingCalls++;
          routingCatalogs.push(candidates);
          content = { categoryIds: selectedCategories ?? candidates.slice(0, 10).map(item => item.id),
            ...(routingTranslation !== undefined ? { queryTranslation: routingTranslation } : {}) };
        }
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(`data: ${JSON.stringify({ model: body.model, choices: [{ index: 0, delta: { content: JSON.stringify(content) } }] })}\n\ndata: [DONE]\n\n`);
        return;
      }
      const isIndex = body.input.some((text) => text.includes('.md\n') || text.includes('.txt\n'));
      if (isIndex) indexingRequests++;
      if (isIndex && holdIndex) await holdIndex;
      if (!isIndex && queryEmbeddingHook) await queryEmbeddingHook(body, response);
      if (response.destroyed) return;
      if (isIndex && failIndex) { response.writeHead(401, { 'content-type': 'application/json' }); response.end('{"error":"private-upstream-detail"}'); return; }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ model: body.model, data: body.input.map((text, index) => ({ index, embedding: text.includes('水处理') ? [0, 1, 0] : [1, 0, 0] })) }));
    } catch { response.writeHead(500); response.end(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  let engine = createKnowledgeEngine(collections);
  async function ready(id: string, differentRevision?: string): Promise<DocumentRecord> {
    const end = Date.now() + 30000;
    while (Date.now() < end) {
      const record = await collections.documents.findOne({ _id: id });
      if (record?.status === 'error') assert.fail(`Indexing failed: ${record.error}`);
      if (record?.status === 'ready' && !record.indexingRunId && (!differentRevision || record.revision !== differentRevision)) return record;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail('Timed out waiting for ready document');
  }
  async function reindexWhenIdle(id: string): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt++) {
      try { await engine.reindex(ownerA, id); return; }
      catch (error) { if (!(error instanceof AppError) || error.code !== 'INDEX_ALREADY_RUNNING') throw error; }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail('Committed document did not finish old revision cleanup');
  }
  async function vector(route: string, body: object) {
    const response = await fetch(`${config.parserUrl}${route}`, { method: 'POST', headers: { authorization: `Bearer ${config.internalToken}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(response.status, 200, `${route}: ${response.status}`);
    return response.json();
  }
  function latch() {
    let release!: () => void;
    const promise = new Promise<void>(resolve => { release = resolve; });
    return { promise, release };
  }
  async function bounded(promise: Promise<unknown>, label: string) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([promise, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), 4000);
      })]);
    } finally { if (timer) clearTimeout(timer); }
  }
  function lexicalSearch(input: Parameters<typeof fetch>[0]) {
    const url = String(input);
    return url.startsWith(`${config.meiliUrl}/indexes/${config.lexicalPrefix}_`) && url.endsWith('/search');
  }
  try {
    await connectDatabase();
    await engine.initialize();
    const records: ProviderRecord[] = [ownerA, ownerB].map((ownerId) => ({ _id: `provider-${ownerId}`, ownerId, name: 'Fixture provider', kind: 'openai',
      baseUrl: `http://127.0.0.1:${address.port}/v1`, keyEncrypted: encrypt('integration-key'), models: [{ id: 'fixture-vector', kind: 'embedding', source: 'manual', dimensions: 3 }, { id: 'fixture-chat', kind: 'chat', source: 'manual', contextWindow: 32768 }], createdAt: time, updatedAt: time }));
    await collections.providers.insertMany(records);
    await collections.users.insertMany(records.map(record => ({ _id: record.ownerId, name: 'Fixture', email: `${record.ownerId}@example.test`, passwordHash: 'unused', createdAt: time,
      settings: { ready: true, chatModel: { providerId: record._id, modelId: 'fixture-chat' }, embeddingModel: { providerId: record._id, modelId: 'fixture-vector' } } })));
    const routingTags = { useCase: '监测许可指标查询', exampleQuestions: ['监测哪些指标？', '频次如何规定？', '许可何时到期？'] };
    const bases: KnowledgeBaseRecord[] = records.map((record, index) => ({ _id: index === 0 ? kbA : kbB, ownerId: record.ownerId,
      name: 'Fixture KB', description: '', embeddingModel: { providerId: record._id, modelId: 'fixture-vector' }, fingerprint: computeKnowledgeFingerprint(publicProvider(record), 'fixture-vector'),
      chunkSize: 1000, chunkOverlap: 100, enhancedParsing: false, createdAt: time, updatedAt: time }));
    await collections.knowledgeBases.insertMany(bases);
    await collections.categories.insertMany([
      { _id: air, ownerId: ownerA, knowledgeBaseId: kbA, parentId: null, name: '大气', routingTags, createdAt: time },
      { _id: child, ownerId: ownerA, knowledgeBaseId: kbA, parentId: air, name: '监测', routingTags, createdAt: time },
      { _id: water, ownerId: ownerA, knowledgeBaseId: kbA, parentId: null, name: '水处理', routingTags, createdAt: time },
      { _id: secretCategory, ownerId: ownerB, knowledgeBaseId: kbB, parentId: null, name: '私密', routingTags, createdAt: time },
    ]);
    const upload = async (ownerId: string, kbId: string, name: string, text: string, category: string | null) => {
      const buffer = Buffer.from(text);
      const [document] = await engine.upload(ownerId, kbId, [{ originalname: name, mimetype: 'text/markdown', buffer, size: buffer.length }], category);
      allDocumentIds.add(document.id);
      return ready(document.id);
    };
    const airDocument = await upload(ownerA, kbA, '大气企业.md', '# 大气企业\n\n年度废气监测频次为每季度一次。', air);
    const tableDocument = await upload(ownerA, kbA, '监测指标.md', '# 大气监测\n\n| 污染物 | 日平均 | 年平均 |\n| --- | --- | --- |\n| PM2.5 | 75 | 35 |\n', child);
    const waterDocument = await upload(ownerA, kbA, '水处理.md', '# 水处理企业\n\n废水每月监测一次。', water);
    const secretDocument = await upload(ownerB, kbB, '私密大气.md', '# 私密大气\n\nOWNER_B_PRIVATE_SENTINEL。', secretCategory);

    await t.test('category descendants and explicit empty arrays define actual candidate scope', async () => {
      const scoped = await engine.scopeDocuments(ownerA, { knowledgeBaseIds: [kbA, kbB], categoryIds: [air] });
      assert.deepEqual(new Set(scoped.map((document) => document._id)), new Set([airDocument._id, tableDocument._id]));
      assert.deepEqual(await engine.scopeDocuments(ownerA, { knowledgeBaseIds: [kbA], categoryIds: [] }), []);
      assert.deepEqual(await engine.scopeDocuments(ownerA, { knowledgeBaseIds: [kbA], documentIds: [] }), []);
      assert.deepEqual((await engine.scopeDocuments(ownerA, { knowledgeBaseIds: [kbA], categoryIds: [air], includeDescendants: false })).map((document) => document._id), [airDocument._id]);
    });

    await t.test('hybrid retrieval returns original table values within both independent scopes', async () => {
      const response = await engine.search(ownerA, { knowledgeBaseIds: [kbA, kbB], query: 'PM2.5 日平均限值是多少？', maxTokens: 12000 },
        { knowledgeBaseIds: [kbA], categoryIds: [air] });
      assert.equal(response.retrievalMode, 'hybrid');
      assert.ok(response.results.length);
      assert.ok(response.results.some((result) => result.text.includes('75')));
      assert.ok(response.results.every((result) => [airDocument._id, tableDocument._id].includes(result.documentId)));
      assert.ok(!JSON.stringify(response).includes('OWNER_B_PRIVATE_SENTINEL'));
      const evidence = response.results.find((result) => result.documentId === tableDocument._id)!;
      assert.match((await engine.fetchEvidence(ownerA, evidence.id)).text, /75/);
      await assert.rejects(engine.fetchEvidence(ownerB, evidence.id), (error) => error instanceof AppError && error.status === 404);
      await assert.rejects(engine.fetchEvidence(ownerA, evidence.id, { knowledgeBaseIds: [kbA], categoryIds: [water] }));
      const denied = await engine.search(ownerA, { knowledgeBaseIds: [kbA], documentIds: [waterDocument._id], query: '监测频次' }, { knowledgeBaseIds: [kbA], categoryIds: [air] });
      assert.equal(denied.results.length, 0);
      const limited = await engine.search(ownerA, { knowledgeBaseIds: [kbA], query: '监测频次', maxTokens: 1000 });
      assert.ok(Buffer.byteLength(JSON.stringify(limited), 'utf8') <= 1000);
    });

    await t.test('document navigation supplements its exact current body scope without replacing global recall', async nav => {
      const laneKb = randomUUID();
      const outsideKb = randomUUID();
      await collections.knowledgeBases.insertMany([
        { ...bases[0], _id: laneKb, name: 'Navigation lane fixture' },
        { ...bases[0], _id: outsideKb, name: 'Outside requested knowledge base' },
      ]);
      const originalFetch = globalThis.fetch;
      try {
        const globalDocument = await upload(ownerA, laneKb, '全局正文候选.md', Array.from({ length: 64 }, (_, index) =>
          `# 全局章节 ${index + 1}\n\nGLOBAL_LANE_KEEP_${index} PM2.5 日平均限值须按原表核实，本段提供监测说明。`).join('\n\n'), null);
        const targetDocument = await upload(ownerA, laneKb, '导航目标文件.md', '# 封面\n\nNAVIGATION_COVER PM2.5 日平均限值适用于本文件列明的监测条件，具体数值见后续章节。\n\n# 指标明细\n\n| 污染物 | 日平均 | 年平均 |\n| --- | --- | --- |\n| PM2.5 | 75 | 35 |\n\n' +
          Array.from({ length: 31 }, (_, index) => `# 导航附录 ${index + 1}\n\nNAVIGATION_EXTRA_${index} 本节提供一般文档说明。`).join('\n\n'), null);
        const nonNavigatedDocument = await upload(ownerA, laneKb, '同范围未导航文件.md', '# 非导航正文\n\nNON_NAVIGATED_LANE_SENTINEL PM2.5 日平均限值不得从补搜通道进入。', null);
        const outsideDocument = await upload(ownerA, outsideKb, '范围外文件.md', '# 范围外正文\n\nOUTSIDE_SCOPE_LANE_SENTINEL PM2.5 日平均限值不得进入。', null);
        const manifest = async (document: DocumentRecord) => JSON.parse(await readFile(document.artifactPath!, 'utf8')) as KnowledgeManifest;
        const [globalManifest, targetManifest, nonNavigatedManifest, outsideManifest, foreignManifest] = await Promise.all(
          [globalDocument, targetDocument, nonNavigatedDocument, outsideDocument, secretDocument].map(manifest));
        const targetChunk = targetManifest.chunks.find(chunk => chunk.sourceType === 'TABLE')!;
        assert.ok(targetChunk);
        assert.ok(targetChunk.tableId);
        assert.notEqual(targetManifest.chunks[0].sectionId, targetChunk.sectionId,
          'The navigation cover must not make the target table eligible through same-section supplementation');
        const hit = (document: DocumentRecord, chunk: KnowledgeChunk, score = 1) =>
          ({ id: chunk.id, documentId: document._id, revision: document.revision!, _rankingScore: score });
        const globalHits = globalManifest.chunks.slice(0, 30).map((chunk, index) => hit(globalDocument, chunk, 1 - index / 1000));
        const translatedGlobalHits = globalManifest.chunks.slice(30, 60).map((chunk, index) => hit(globalDocument, chunk, 1 - index / 1000));
        assert.equal(globalHits.length, 30);
        assert.equal(translatedGlobalHits.length, 30);
        const targetHit = hit(targetDocument, targetChunk);
        const navigationHit = (document: DocumentRecord) =>
          ({ id: `navigation-${document._id}`, documentId: document._id, revision: document.revision!, _rankingScore: 1 });
        const query = 'PM2.5 日平均限值';
        const translatedQuery = 'PM2.5 daily average limits';
        type LaneHit = ReturnType<typeof hit>;
        type LaneRequest = { q: string; filter: string[]; limit: number; attributesToRetrieve: string[] };
        async function searchLane(options: { supplemental?: LaneHit[]; supplementalStatus?: number; allNavigated?: boolean;
          overflowGlobal?: boolean; bilingual?: boolean; beforeSupplementalResponse?: () => Promise<void> } = {}) {
          const chunks: LaneRequest[] = [];
          const navigation: LaneRequest[] = [];
          const controller = new AbortController();
          const previousTranslation = routingTranslation;
          routingTranslation = options.bilingual ? translatedQuery : undefined;
          let running: Promise<unknown> | undefined;
          globalThis.fetch = (async (input, init) => {
            // Exclude semantic candidates to prove the new body lane, rather
            // than an embedding or existing same-section heuristic, finds the table.
            if (String(input) === `${config.parserUrl}/vectors/query`)
              return new Response('[]', { headers: { 'content-type': 'application/json' } });
            if (!lexicalSearch(input)) return originalFetch(input, init);
            const request = JSON.parse(String(init?.body)) as LaneRequest;
            assert.ok((options.bilingual ? [query, translatedQuery] : [query]).includes(request.q),
              'Each language lane must use one faithful normalized query');
            assert.equal(request.filter[0], `ownerId = ${JSON.stringify(ownerA)}`);
            assert.ok(!JSON.stringify(request.filter).includes(secretDocument._id));
            assert.ok(!JSON.stringify(request.filter).includes(outsideDocument._id));
            let hits: Array<LaneHit | ReturnType<typeof navigationHit>>;
            if (String(input).endsWith('_documents/search')) {
              navigation.push(request);
              assert.equal(request.limit, 6);
              hits = (options.allNavigated ? [globalDocument, targetDocument, nonNavigatedDocument] : [targetDocument]).map(navigationHit);
            } else {
              chunks.push(request);
              assert.equal(request.limit, 30);
              const languageChunkRequests = chunks.filter(chunkRequest => chunkRequest.q === request.q).length;
              assert.ok(languageChunkRequests <= 2, 'Each language query gets at most one extra body request');
              const languageGlobalHits = request.q === translatedQuery ? translatedGlobalHits : globalHits;
              if (languageChunkRequests === 1) hits = options.overflowGlobal ? languageGlobalHits : languageGlobalHits.slice(0, 1);
              else {
                assert.deepEqual(request.filter, [`ownerId = ${JSON.stringify(ownerA)}`,
                  `((documentId = ${JSON.stringify(targetDocument._id)} AND revision = ${JSON.stringify(targetDocument.revision)}))`]);
                await options.beforeSupplementalResponse?.();
                if (options.supplementalStatus)
                  return new Response('{}', { status: options.supplementalStatus, headers: { 'content-type': 'application/json' } });
                hits = options.supplemental ?? [];
              }
            }
            return new Response(JSON.stringify({ hits }), { headers: { 'content-type': 'application/json' } });
          }) as typeof fetch;
          try {
            const result = engine.search(ownerA, { knowledgeBaseIds: [laneKb, kbB], query, topK: 20, maxTokens: 24000 }, undefined, controller.signal);
            running = result.catch(() => {});
            const response = await result;
            return { response, chunks, navigation };
          } finally {
            controller.abort();
            await running;
            globalThis.fetch = originalFetch;
            routingTranslation = previousTranslation;
          }
        }

        await nav.test('a table buried beyond thirty global chunks is found only by the navigated body request', async () => {
          const control = await searchLane({ overflowGlobal: true });
          assert.ok(!control.response.results.some(item => item.tableId === targetChunk.tableId),
            'Without supplemental body hits neither the navigation cover nor vectors may find this table');
          const found = await searchLane({ supplemental: [targetHit, targetHit], overflowGlobal: true });
          assert.equal(found.chunks.length, 2);
          assert.equal(found.navigation.length, 1);
          const tables = found.response.results.filter(item => item.documentId === targetDocument._id && item.mode === 'TABLE');
          assert.equal(tables.length, 1, 'Duplicate supplemental hits must not duplicate evidence');
          const unique = await searchLane({ supplemental: [targetHit], overflowGlobal: true });
          assert.equal(tables[0].score, unique.response.results.find(item => item.documentId === targetDocument._id && item.mode === 'TABLE')?.score,
            'Duplicate supplemental hits must not inflate fused keyword ranking scores');
          assert.match(tables[0].text, /75/);
          assert.ok(found.response.results.some(item => item.documentId === globalDocument._id),
            'Supplemental recall must retain, rather than replace, original global candidates');
          assert.ok(tables[0].methods.includes('KEYWORD'));
        });

        await nav.test('two full bilingual global rankings cannot consume the reserved navigation body lane', async () => {
          assert.equal(new Set([...globalHits, ...translatedGlobalHits].map(item => item.id)).size, 60,
            'The two language queries must really return different full global result sets');
          const supplemental = targetManifest.chunks.filter(chunk =>
            chunk.sectionId !== targetChunk.sectionId && chunk.id !== targetManifest.chunks[0].id)
            .slice(0, 29).map(chunk => hit(targetDocument, chunk));
          assert.equal(supplemental.length, 29);
          supplemental.push(targetHit);
          // Both languages repeat the same 30 navigated body hits. The target
          // table is deliberately last, and its section is absent from every
          // other candidate, so neither duplicate fusion nor section expansion
          // can hide an incorrectly starved navigation lane.
          const { response, chunks, navigation } = await searchLane({ supplemental, overflowGlobal: true, bilingual: true });
          assert.equal(chunks.length, 4);
          assert.equal(navigation.length, 2);
          for (const languageQuery of [query, translatedQuery]) {
            assert.equal(chunks.filter(request => request.q === languageQuery).length, 2);
            assert.equal(navigation.filter(request => request.q === languageQuery).length, 1);
          }
          const tables = response.results.filter(item => item.documentId === targetDocument._id && item.mode === 'TABLE');
          assert.equal(tables.length, 1, 'The final navigated table must survive two saturated global language lanes');
          assert.match(tables[0].text, /75/);
          assert.ok(tables[0].methods.includes('KEYWORD'));
          assert.equal(tables[0].score, 1 / 120,
            'Global recall keeps 30 ranks, navigation keeps 30, and cross-language duplicates must not inflate rank-60 RRF');
          const coverRule = response.results.find(item => item.documentId === targetDocument._id && item.text.includes('NAVIGATION_COVER'));
          assert.ok(coverRule, 'The table applicability rule should still be cited independently');
          assert.equal(coverRule.score, tables[0].score,
            'With all 60 body slots occupied, a cover may inherit its table rule score but must not become an extra rank-61 keyword candidate');
          assert.ok(response.results.some(item => item.documentId === globalDocument._id),
            'Reserving navigation capacity must retain the original global baseline');
        });

        await nav.test('supplemental results cannot inject foreign, out-of-scope, old or non-navigated hits', async () => {
          const rejected: Array<[string, LaneHit]> = [
            ['foreign owner', hit(secretDocument, foreignManifest.chunks[0])],
            ['outside requested knowledge base', hit(outsideDocument, outsideManifest.chunks[0])],
            ['old revision', { ...targetHit, revision: 'retired-revision' }],
            ['authorized but not navigated', hit(nonNavigatedDocument, nonNavigatedManifest.chunks[0])],
          ];
          for (const [reason, injected] of rejected) {
            const { response, chunks } = await searchLane({ supplemental: [injected] });
            assert.equal(chunks.length, 2);
            assert.ok(!response.results.some(item => item.mode === 'TABLE' && item.documentId === targetDocument._id),
              `A rejected ${reason} hit must not expose the target table through a stale identity`);
            assert.ok(response.results.every(item => [globalDocument._id, targetDocument._id].includes(item.documentId)), reason);
            for (const marker of ['OWNER_B_PRIVATE_SENTINEL', 'OUTSIDE_SCOPE_LANE_SENTINEL', 'NON_NAVIGATED_LANE_SENTINEL'])
              assert.ok(!JSON.stringify(response).includes(marker), `${reason}: ${marker}`);
          }
        });

        await nav.test('navigation spanning the whole scope does not repeat the global body request', async () => {
          const { response, chunks, navigation } = await searchLane({ allNavigated: true });
          assert.equal(chunks.length, 1);
          assert.equal(navigation.length, 1);
          assert.ok(response.results.some(item => item.documentId === globalDocument._id));
        });

        await nav.test('a supplemental 503 preserves completed global lexical evidence and reports degradation', async () => {
          const { response, chunks } = await searchLane({ supplementalStatus: 503 });
          assert.equal(chunks.length, 2);
          assert.equal(response.degraded, true);
          assert.ok(response.warnings.some(warning => warning.includes('关键词')));
          assert.ok(response.results.some(item => item.documentId === globalDocument._id));
        });

        await nav.test('a supplemental 401 aborts the whole search and closes an in-flight embedding request', async () => {
          const embeddingStarted = latch();
          const embeddingClosed = latch();
          const cleanup = latch();
          queryEmbeddingHook = async (_body, response) => {
            response.once('close', embeddingClosed.release);
            embeddingStarted.release();
            await Promise.race([embeddingClosed.promise, cleanup.promise]);
          };
          try {
            const result = searchLane({ supplementalStatus: 401,
              beforeSupplementalResponse: () => bounded(embeddingStarted.promise, 'held embedding before supplemental auth failure') });
            await bounded(assert.rejects(result, error => error instanceof AppError && error.code === 'LEXICAL_AUTH_FAILED'),
              'supplemental authentication failure');
            await bounded(embeddingClosed.promise, 'supplemental auth failure to close sibling embedding');
          } finally { cleanup.release(); queryEmbeddingHook = null; }
        });
      } finally {
        queryEmbeddingHook = null;
        globalThis.fetch = originalFetch;
        await engine.removeKnowledgeBase(ownerA, laneKb);
        await engine.removeKnowledgeBase(ownerA, outsideKb);
      }
    });

    await t.test('semantic query begins while lexical requests are still pending', async () => {
      const originalFetch = globalThis.fetch;
      const lexicalGate = latch();
      const embeddingStarted = latch();
      const controller = new AbortController();
      let pendingLexical = 0;
      let observedOverlap = false;
      let running: Promise<unknown> | undefined;
      globalThis.fetch = (async (input, init) => {
        if (!lexicalSearch(input)) return originalFetch(input, init);
        pendingLexical++;
        try {
          await Promise.race([lexicalGate.promise, new Promise<never>((_, reject) => {
            const signal = init?.signal;
            if (signal?.aborted) reject(signal.reason);
            else signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          })]);
          return await originalFetch(input, init);
        } finally { pendingLexical--; }
      }) as typeof fetch;
      queryEmbeddingHook = async () => {
        observedOverlap = pendingLexical > 0;
        embeddingStarted.release();
        lexicalGate.release();
      };
      try {
        const result = engine.search(ownerA, { knowledgeBaseIds: [kbA], query: '监测频次', topK: 20, maxTokens: 12000 }, undefined, controller.signal);
        running = result.catch(() => {});
        await bounded(embeddingStarted.promise, 'embedding while lexical is blocked');
        const response = await result;
        assert.ok(observedOverlap, 'Embedding must begin before lexical searches finish');
        assert.equal(pendingLexical, 0);
        assert.equal(response.retrievalMode, 'hybrid');
        assert.ok(response.results.length);
      } finally {
        controller.abort();
        lexicalGate.release();
        queryEmbeddingHook = null;
        await running;
        globalThis.fetch = originalFetch;
      }
    });

    await t.test('independent vector spaces use at most two workers and retain ranking across completion orders', async () => {
      const extraBases: string[] = [];
      const extraProviders: string[] = [];
      const originalFetch = globalThis.fetch;
      const modelNames = ['fixture-vector', 'fixture-vector-second', 'fixture-vector-third'];
      try {
        for (const modelName of modelNames.slice(1)) {
          const record: ProviderRecord = { ...records[0], _id: randomUUID(),
            models: [{ id: modelName, kind: 'embedding', source: 'manual', dimensions: 3 }] };
          const base: KnowledgeBaseRecord = { ...bases[0], _id: randomUUID(), name: `Concurrency ${modelName}`,
            embeddingModel: { providerId: record._id, modelId: modelName }, fingerprint: computeKnowledgeFingerprint(publicProvider(record), modelName) };
          extraProviders.push(record._id); extraBases.push(base._id);
          await collections.providers.insertOne(record);
          await collections.knowledgeBases.insertOne(base);
          await upload(ownerA, base._id, `${modelName}.md`, `# 监测频次\n\n${modelName} 的监测频次为每周一次。`, null);
        }
        // No lexical candidates: differences in semantic completion order would
        // otherwise be obscured by the same keyword rankings on both requests.
        globalThis.fetch = (async (input, init) => lexicalSearch(input)
          ? new Response(JSON.stringify({ hits: [] }), { headers: { 'content-type': 'application/json' } })
          : originalFetch(input, init)) as typeof fetch;
        async function searchInOrder(completeSecondFirst: boolean) {
          const gates = new Map(modelNames.map(model => [model, latch()]));
          const firstTwoStarted = latch();
          const thirdStarted = latch();
          const seen: string[] = [];
          let active = 0;
          let peak = 0;
          const controller = new AbortController();
          let running: Promise<unknown> | undefined;
          queryEmbeddingHook = async body => {
            assert.ok(gates.has(body.model));
            seen.push(body.model);
            active++; peak = Math.max(peak, active);
            if (seen.length === 2) firstTwoStarted.release();
            if (seen.length === 3) thirdStarted.release();
            try { await gates.get(body.model)!.promise; }
            finally { active--; }
          };
          try {
            const result = engine.search(ownerA, { knowledgeBaseIds: [kbA, ...extraBases, kbB], query: '监测频次', topK: 20, maxTokens: 24000 }, undefined, controller.signal);
            running = result.catch(() => {});
            await bounded(firstTwoStarted.promise, 'first two vector workers');
            // Let other accepted loopback requests reach their handlers before
            // releasing a slot, so an unbounded third worker cannot go unnoticed.
            await new Promise<void>(resolve => setImmediate(resolve));
            assert.equal(seen.length, 2, 'A third model must wait for a free worker');
            assert.equal(new Set(seen).size, 2);
            gates.get(seen[completeSecondFirst ? 1 : 0])!.release();
            await bounded(thirdStarted.promise, 'third vector worker after one finishes');
            assert.equal(peak, 2);
            for (const gate of gates.values()) gate.release();
            const response = await result;
            assert.equal(active, 0);
            assert.ok(response.results.some(item => extraBases.includes(item.knowledgeBaseId)));
            assert.ok(response.results.every(item => item.knowledgeBaseId !== kbB));
            assert.ok(!JSON.stringify(response).includes('OWNER_B_PRIVATE_SENTINEL'));
            return response.results.map(({ id, score, methods }) => ({ id, score, methods }));
          } finally {
            controller.abort();
            for (const gate of gates.values()) gate.release();
            queryEmbeddingHook = null;
            await running;
          }
        }
        const first = await searchInOrder(false);
        const reversed = await searchInOrder(true);
        assert.deepEqual(reversed, first, 'Response timing must not change cross-space fusion order or evidence scores');
      } finally {
        queryEmbeddingHook = null;
        globalThis.fetch = originalFetch;
        for (const kbId of extraBases) await engine.removeKnowledgeBase(ownerA, kbId);
        await collections.providers.deleteMany({ _id: { $in: extraProviders }, ownerId: ownerA });
      }
    });

    await t.test('a recoverable lexical failure cancels its pair while preserving the semantic fallback', async () => {
      const originalFetch = globalThis.fetch;
      const cleanup = latch();
      const controller = new AbortController();
      let lexicalCalls = 0;
      let abortedPair = 0;
      let semanticStarted = false;
      let running: Promise<unknown> | undefined;
      queryEmbeddingHook = async () => { semanticStarted = true; };
      globalThis.fetch = (async (input, init) => {
        if (!lexicalSearch(input)) return originalFetch(input, init);
        if (++lexicalCalls === 1) return new Response('{}', { status: 503, headers: { 'content-type': 'application/json' } });
        return new Promise<Response>((resolve, reject) => {
          const signal = init?.signal;
          const aborted = () => { abortedPair++; reject(signal?.reason); };
          if (signal?.aborted) aborted();
          else signal?.addEventListener('abort', aborted, { once: true });
          cleanup.promise.then(() => resolve(new Response(JSON.stringify({ hits: [] }))));
        });
      }) as typeof fetch;
      try {
        const result = engine.search(ownerA, { knowledgeBaseIds: [kbA], query: '监测频次', topK: 20, maxTokens: 12000 }, undefined, controller.signal);
        running = result.catch(() => {});
        const response = await result;
        assert.ok(semanticStarted);
        assert.equal(abortedPair, 1, 'The failed keyword query must close its remaining paired request');
        assert.equal(response.retrievalMode, 'vector');
        assert.equal(response.degraded, true);
        assert.ok(response.results.length);
        assert.ok(response.results.every(item => [airDocument._id, tableDocument._id, waterDocument._id].includes(item.documentId)));
        assert.ok(response.warnings.some(warning => warning.includes('关键词')));
      } finally {
        controller.abort();
        cleanup.release();
        queryEmbeddingHook = null;
        await running;
        globalThis.fetch = originalFetch;
      }
    });

    await t.test('an unrecoverable lexical failure cancels and settles active sibling retrieval requests', async () => {
      const originalFetch = globalThis.fetch;
      const embeddingStarted = latch();
      const embeddingClosed = latch();
      const lexicalAborted = latch();
      const allowLexicalSettle = latch();
      const cleanup = latch();
      let lexicalCalls = 0;
      let abortedLexical = 0;
      let pendingLexical = 0;
      let searchSettled = false;
      let running: Promise<unknown> | undefined;
      const controller = new AbortController();
      queryEmbeddingHook = async (_body, response) => {
        response.once('close', () => { embeddingClosed.release(); });
        embeddingStarted.release();
        await Promise.race([embeddingClosed.promise, cleanup.promise]);
      };
      globalThis.fetch = (async (input, init) => {
        if (!lexicalSearch(input)) return originalFetch(input, init);
        if (++lexicalCalls === 1) {
          await embeddingStarted.promise;
          return new Response('{}', { status: 401, headers: { 'content-type': 'application/json' } });
        }
        pendingLexical++;
        try {
          return await new Promise<Response>((resolve, reject) => {
            const signal = init?.signal;
            const aborted = () => {
              abortedLexical++;
              lexicalAborted.release();
              // Real adapters may need asynchronous socket/body cleanup after
              // receiving abort. Returning the outer failure must wait for it.
              allowLexicalSettle.promise.then(() => reject(signal?.reason));
            };
            if (signal?.aborted) aborted();
            else signal?.addEventListener('abort', aborted, { once: true });
            cleanup.promise.then(() => resolve(new Response(JSON.stringify({ hits: [] }))));
          });
        } finally { pendingLexical--; }
      }) as typeof fetch;
      try {
        const result = engine.search(ownerA, { knowledgeBaseIds: [kbA], query: '监测频次', topK: 20 }, undefined, controller.signal);
        running = result.then(() => { searchSettled = true; }, () => { searchSettled = true; });
        await bounded(embeddingStarted.promise, 'held query embedding');
        await bounded(lexicalAborted.promise, 'sibling lexical abort request');
        await bounded(embeddingClosed.promise, 'cancelled embedding connection to close');
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(searchSettled, false, 'Abort alone does not mean all sibling requests have settled');
        assert.equal(pendingLexical, 1);
        allowLexicalSettle.release();
        await bounded(assert.rejects(result, error => error instanceof AppError && error.code === 'LEXICAL_AUTH_FAILED'), 'fatal lexical error without leaked work');
        assert.ok(abortedLexical > 0, 'Other lexical requests must be aborted on fatal failure');
        assert.equal(pendingLexical, 0, 'Sibling promises must settle before returning the failure');
        await bounded(embeddingClosed.promise, 'cancelled embedding connection to close');
      } finally {
        controller.abort();
        allowLexicalSettle.release();
        cleanup.release();
        embeddingStarted.release();
        queryEmbeddingHook = null;
        await running;
        globalThis.fetch = originalFetch;
      }
    });

    await t.test('unclassified defaults stay inside authorized scope and category changes preserve vector revisions', async () => {
      const kb = randomUUID();
      const chosen = randomUUID();
      const excluded = randomUUID();
      await collections.knowledgeBases.insertOne({ ...bases[0], _id: kb, name: '未分类候选范围测试' });
      try {
        const defaultDocument = await upload(ownerA, kb, '默认监测.md', '# 监测记录\n\nDEFAULT_SCOPE_ONLY 监测频次为每周一次。', null);
        assert.equal(defaultDocument.categoryId, null);
        assert.equal(defaultDocument.status, 'ready');
        const callsBefore = routingCalls;
        const defaultOnly = await engine.search(ownerA, { knowledgeBaseIds: [kb, kbB], query: '监测频次', topK: 20, maxTokens: 12000 });
        assert.equal(defaultOnly.scope.documents, 1);
        assert.ok(defaultOnly.results.some(item => item.documentId === defaultDocument._id));
        assert.deepEqual(defaultOnly.routing?.selectedCategories, []);
        if (routingCalls > callsBefore) assert.deepEqual(routingCatalogs.at(-1), []);
        await collections.categories.insertMany([
          { _id: chosen, ownerId: ownerA, knowledgeBaseId: kb, parentId: null, name: '已选监测', routingTags, createdAt: time },
          { _id: excluded, ownerId: ownerA, knowledgeBaseId: kb, parentId: null, name: '未选监测', routingTags, createdAt: time },
        ]);
        const chosenDocument = await upload(ownerA, kb, '已选监测.md', '# 监测记录\n\nCHOSEN_SCOPE_ONLY 监测频次为每月一次。', chosen);
        const excludedDocument = await upload(ownerA, kb, '未选监测.md', '# 监测记录\n\nEXCLUDED_SCOPE_ONLY 监测频次为每天一次。', excluded);
        const orphanDocument = await upload(ownerA, kb, '失效分类监测.md', '# 监测记录\n\nORPHAN_SCOPE_ONLY 监测频次为每两周一次。', null);
        // Existing but foreign-owner/foreign-KB references are invalid locally.
        await collections.documents.updateOne({ _id: orphanDocument._id, ownerId: ownerA }, { $set: { categoryId: secretCategory } });
        selectedCategories = [chosen];
        const combined = await engine.search(ownerA, { knowledgeBaseIds: [kb, kbB], query: '监测频次', topK: 20, maxTokens: 12000 });
        const combinedIds = new Set([defaultDocument._id, orphanDocument._id, chosenDocument._id]);
        assert.equal(combined.scope.documents, 3);
        assert.deepEqual(new Set(combined.results.map(item => item.documentId)), combinedIds);
        assert.deepEqual(combined.routing?.selectedCategories.map(item => item.id), [chosen]);
        assert.deepEqual(new Set(routingCatalogs.at(-1)!.map(item => item.id)), new Set([chosen, excluded]));
        assert.ok(!JSON.stringify(combined).includes('OWNER_B_PRIVATE_SENTINEL'));
        assert.ok(!JSON.stringify(combined).includes('EXCLUDED_SCOPE_ONLY'));
        selectedCategories = [];
        const noCategory = await engine.search(ownerA, { knowledgeBaseIds: [kb], query: '监测频次', topK: 20, maxTokens: 12000 });
        assert.equal(noCategory.scope.documents, 2);
        assert.deepEqual(new Set(noCategory.results.map(item => item.documentId)), new Set([defaultDocument._id, orphanDocument._id]));
        assert.ok(!noCategory.results.some(item => item.documentId === excludedDocument._id || item.documentId === chosenDocument._id));

        selectedCategories = [chosen];
        const categoryRestricted = await engine.search(ownerA, { knowledgeBaseIds: [kb], query: '监测频次', topK: 20 },
          { knowledgeBaseIds: [kb], categoryIds: [chosen], includeDescendants: false });
        assert.equal(categoryRestricted.scope.documents, 1);
        assert.ok(categoryRestricted.results.length && categoryRestricted.results.every(item => item.documentId === chosenDocument._id));
        selectedCategories = null;
        const fileRestricted = await engine.search(ownerA, { knowledgeBaseIds: [kb], query: '监测频次', topK: 20 },
          { knowledgeBaseIds: [kb], documentIds: [defaultDocument._id] });
        assert.equal(fileRestricted.scope.documents, 1);
        assert.ok(fileRestricted.results.length && fileRestricted.results.every(item => item.documentId === defaultDocument._id));
        const denied = await engine.search(ownerA, { knowledgeBaseIds: [kb], documentIds: [defaultDocument._id, orphanDocument._id], query: '监测频次' },
          { knowledgeBaseIds: [kb], categoryIds: [chosen] });
        assert.deepEqual(denied.results, []);
        assert.equal(denied.scope.documents, 0);
        const beforeRequests = indexingRequests;
        const revision = defaultDocument.revision;
        const original = await readFile(defaultDocument.filePath);
        await collections.documents.updateOne({ _id: defaultDocument._id, ownerId: ownerA }, { $set: { categoryId: chosen } });
        const classified = await collections.documents.findOne({ _id: defaultDocument._id, ownerId: ownerA });
        assert.equal(classified?.revision, revision);
        assert.equal(classified?.indexingRunId, undefined);
        assert.equal((await engine.scopeDocuments(ownerA, { knowledgeBaseIds: [kb], categoryIds: [chosen] })).length, 2);
        await collections.documents.updateOne({ _id: defaultDocument._id, ownerId: ownerA }, { $set: { categoryId: null } });
        assert.equal((await collections.documents.findOne({ _id: defaultDocument._id, ownerId: ownerA }))?.revision, revision);
        assert.equal(indexingRequests, beforeRequests);
        assert.deepEqual(await readFile(defaultDocument.filePath), original);
        const unchangedVectors = await vector('/vectors/query', { ownerId: ownerA, documentIds: [defaultDocument._id],
          revisions: { [defaultDocument._id]: revision }, fingerprint: bases[0].fingerprint, vector: [1, 0, 0], limit: 30 }) as Array<{ documentId: string; revision: string }>;
        assert.ok(unchangedVectors.length && unchangedVectors.every(item => item.documentId === defaultDocument._id && item.revision === revision));
      } finally {
        selectedCategories = null;
        await engine.removeKnowledgeBase(ownerA, kb);
      }
    });

    await t.test('pgvector scopes owner/document/revision before distance order and LIMIT', async () => {
      const synthetic = `vector-${suffix}`;
      const foreign = `vector-foreign-${suffix}`;
      allDocumentIds.add(synthetic);
      allDocumentIds.add(foreign);
      await vector('/vectors/upsert', { ownerId: ownerA, documentId: synthetic, revision: 'old', fingerprint: 'fixture-vectors', chunks: [{ id: 'old-nearest', text: 'old', vector: [1, 0, 0] }] });
      await vector('/vectors/upsert', { ownerId: ownerA, documentId: synthetic, revision: 'current', fingerprint: 'fixture-vectors', chunks: [{ id: 'near', text: 'near', vector: [0.9, 0.1, 0] }, { id: 'far', text: 'far', vector: [0, 1, 0] }] });
      await vector('/vectors/upsert', { ownerId: ownerB, documentId: foreign, revision: 'current', fingerprint: 'fixture-vectors', chunks: [{ id: 'foreign-nearest', text: 'foreign', vector: [1, 0, 0] }] });
      const found = await vector('/vectors/query', { ownerId: ownerA, documentIds: [synthetic, foreign], revisions: { [synthetic]: 'current', [foreign]: 'current' }, fingerprint: 'fixture-vectors', vector: [1, 0, 0], limit: 1 }) as Array<{ id: string }>;
      assert.deepEqual(found.map((hit) => hit.id), ['near']);
    });

    await t.test('reindex preserves ready revision until new vectors and lexical tasks commit', async () => {
      holdIndex = new Promise((resolve) => { indexControl.release = resolve; });
      await reindexWhenIdle(airDocument._id);
      const during = await collections.documents.findOne({ _id: airDocument._id });
      assert.equal(during?.status, 'ready');
      assert.equal(during?.revision, airDocument.revision);
      await assert.rejects(engine.reindex(ownerA, airDocument._id), (error) => error instanceof AppError && error.code === 'INDEX_ALREADY_RUNNING');
      indexControl.release!();
      holdIndex = null;
      const after = await ready(airDocument._id, airDocument.revision!);
      assert.notEqual(after.revision, airDocument.revision);
    });

    await t.test('failed reindex preserves last committed evidence and never publishes a pending revision', async () => {
      const before = await collections.documents.findOne({ _id: airDocument._id });
      failIndex = true;
      await reindexWhenIdle(airDocument._id);
      const end = Date.now() + 10000;
      let after: DocumentRecord | null = null;
      while (Date.now() < end) {
        after = await collections.documents.findOne({ _id: airDocument._id });
        if (after && !after.indexingRunId && after.error) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      failIndex = false;
      assert.equal(after?.status, 'ready');
      assert.equal(after?.revision, before?.revision);
      assert.match(after?.error ?? '', /密钥/);
      assert.ok(!after?.error?.includes('private-upstream-detail'));
    });

    await t.test('changed embedding endpoint requires explicit rebind rather than mixing vector spaces', async () => {
      await collections.providers.updateOne({ _id: records[0]._id }, { $set: { baseUrl: `${records[0].baseUrl}/changed` } });
      await assert.rejects(engine.search(ownerA, { knowledgeBaseIds: [kbA], query: '监测' }), (error) => error instanceof AppError && error.code === 'EMBEDDING_SPACE_CHANGED');
      await collections.providers.updateOne({ _id: records[0]._id }, { $set: { baseUrl: records[0].baseUrl } });
    });

    await t.test('explicit rebind hides old vector space and rebuilds retained originals', async () => {
      const before = await collections.documents.find({ ownerId: ownerA, knowledgeBaseId: kbA }).toArray();
      await collections.providers.updateOne({ _id: records[0]._id }, { $set: { baseUrl: `${records[0].baseUrl}/new-space` } });
      holdIndex = new Promise((resolve) => { indexControl.release = resolve; });
      await engine.rebindKnowledgeBase(ownerA, kbA, { providerId: records[0]._id, modelId: 'fixture-vector' });
      assert.deepEqual(await engine.scopeDocuments(ownerA, { knowledgeBaseIds: [kbA] }), []);
      indexControl.release!();
      holdIndex = null;
      for (const document of before) await ready(document._id, document.revision!);
      const after = await collections.knowledgeBases.findOne({ _id: kbA });
      assert.notEqual(after?.fingerprint, bases[0].fingerprint);
      const response = await engine.search(ownerA, { knowledgeBaseIds: [kbA], categoryIds: [air], query: '监测频次', maxTokens: 12000 });
      assert.ok(response.results.length);
    });

    await t.test('a model-switch intent blocks the old space and retries its commit without resetting tasks', async () => {
      const before = await collections.documents.find({ ownerId: ownerA, knowledgeBaseId: kbA }).toArray();
      const oldBase = await collections.knowledgeBases.findOne({ _id: kbA, ownerId: ownerA });
      const untouched = await collections.documents.findOne({ _id: secretDocument._id, ownerId: ownerB });
      await collections.providers.updateOne({ _id: records[0]._id, ownerId: ownerA }, { $set: { baseUrl: `${records[0].baseUrl}/recover-live` } });
      const originalUpdate = collections.knowledgeBases.updateOne;
      let rejectedCommits = 0;
      collections.knowledgeBases.updateOne = (async (...args: unknown[]) => {
        const filter = args[0] as { _id?: string; ownerId?: string };
        const update = args[1] as { $unset?: { rebuildIntent?: string } };
        if (filter._id === kbA && filter.ownerId === ownerA && update.$unset?.rebuildIntent === '') {
          rejectedCommits++;
          throw new Error('INJECTED_REBUILD_COMMIT_UNAVAILABLE');
        }
        return Reflect.apply(originalUpdate, collections.knowledgeBases, args);
      }) as typeof originalUpdate;
      let runId = '';
      try {
        const selection = { providerId: records[0]._id, modelId: 'fixture-vector' };
        await assert.rejects(engine.rebindKnowledgeBase(ownerA, kbA, selection), /INJECTED_REBUILD_COMMIT_UNAVAILABLE/);
        const interrupted = await collections.knowledgeBases.findOne({ _id: kbA, ownerId: ownerA });
        assert.ok(interrupted?.rebuildIntent);
        runId = interrupted.rebuildIntent.runId;
        assert.equal(interrupted.fingerprint, oldBase!.fingerprint);
        const tasks = await collections.documents.find({ ownerId: ownerA, knowledgeBaseId: kbA }).toArray();
        assert.ok(tasks.every(document => document.status === 'pending' && document.indexTask?.runId === runId));
        assert.ok(tasks.every(document => document.indexTask?.fingerprint === interrupted.rebuildIntent!.fingerprint));
        const busy = (status: number) => (error: unknown) => error instanceof AppError && error.code === 'KNOWLEDGE_BASE_REBUILD_PENDING' && error.status === status;
        await assert.rejects(engine.search(ownerA, { knowledgeBaseIds: [kbA], query: '监测' }), busy(503));
        await assert.rejects(engine.scopeDocuments(ownerA, { knowledgeBaseIds: [kbA] }), busy(503));
        await assert.rejects(engine.reindex(ownerA, airDocument._id), busy(409));
        const buffer = Buffer.from('intent期间不得上传');
        await assert.rejects(engine.upload(ownerA, kbA, [{ originalname: 'busy.txt', mimetype: 'text/plain', buffer, size: buffer.length }], air), busy(409));
        const checkpoint = tasks[0];
        await collections.documents.updateOne({ _id: checkpoint._id, ownerId: ownerA }, { $set: { 'indexTask.attempt': 2 } });
        await assert.rejects(engine.rebindKnowledgeBase(ownerA, kbA, selection), /INJECTED_REBUILD_COMMIT_UNAVAILABLE/);
        const replayed = await collections.documents.findOne({ _id: checkpoint._id, ownerId: ownerA });
        assert.equal(replayed?.indexTask?.runId, runId);
        assert.equal(replayed?.indexTask?.attempt, 2, 'Intent replay must not replace an existing task/checkpoint');
        assert.equal((await collections.documents.findOne({ _id: secretDocument._id, ownerId: ownerB }))?.revision, untouched?.revision);
      } finally { collections.knowledgeBases.updateOne = originalUpdate; }
      // No explicit rebind or engine restart: periodic maintenance must complete
      // the persisted transaction once Mongo writes become available again.
      for (const document of before) await ready(document._id, document.revision!);
      const recovered = await collections.knowledgeBases.findOne({ _id: kbA, ownerId: ownerA });
      assert.equal(recovered?.rebuildIntent, undefined);
      assert.notEqual(recovered?.fingerprint, oldBase!.fingerprint);
      assert.ok(rejectedCommits >= 2);
      assert.ok(runId);
    });

    await t.test('initialization completes an interrupted task bulk write using the same model-switch intent', async () => {
      const before = await collections.documents.find({ ownerId: ownerA, knowledgeBaseId: kbA }).toArray();
      const oldBase = await collections.knowledgeBases.findOne({ _id: kbA, ownerId: ownerA });
      await collections.providers.updateOne({ _id: records[0]._id, ownerId: ownerA }, { $set: { baseUrl: `${records[0].baseUrl}/recover-restart` } });
      const originalUpdateMany = collections.documents.updateMany;
      collections.documents.updateMany = (async (...args: unknown[]) => {
        const filter = args[0] as { ownerId?: string; knowledgeBaseId?: string };
        const update = args[1] as { $set?: { indexTask?: { runId: string } } };
        if (filter.ownerId === ownerA && filter.knowledgeBaseId === kbA && update.$set?.indexTask) {
          const first = await collections.documents.findOne(filter);
          assert.ok(first);
          await Reflect.apply(collections.documents.updateOne, collections.documents, [{ _id: first._id, ownerId: ownerA }, args[1]]);
          throw new Error('INJECTED_REBUILD_PARTIAL_BULK');
        }
        return Reflect.apply(originalUpdateMany, collections.documents, args);
      }) as typeof originalUpdateMany;
      let runId = '';
      try {
        await assert.rejects(engine.rebindKnowledgeBase(ownerA, kbA, { providerId: records[0]._id, modelId: 'fixture-vector' }), /INJECTED_REBUILD_PARTIAL_BULK/);
        const interrupted = await collections.knowledgeBases.findOne({ _id: kbA, ownerId: ownerA });
        assert.ok(interrupted?.rebuildIntent);
        runId = interrupted.rebuildIntent.runId;
        assert.equal(interrupted.fingerprint, oldBase!.fingerprint);
        const tasks = await collections.documents.find({ ownerId: ownerA, knowledgeBaseId: kbA }).toArray();
        assert.equal(tasks.filter(document => document.indexTask?.runId === runId).length, 1);
        assert.ok(tasks.some(document => document.status === 'ready' && !document.indexTask));
        await assert.rejects(engine.search(ownerA, { knowledgeBaseIds: [kbA], query: '监测' }), (error: unknown) => error instanceof AppError && error.status === 503);
        await engine.shutdown();
      } finally { collections.documents.updateMany = originalUpdateMany; }
      const staleStaging = path.join(config.dataDirectory, 'uploads', 'request-Ab1234');
      const retainedDirectory = path.join(config.dataDirectory, 'uploads', 'request-retain-other-name');
      const retainedFile = path.join(config.dataDirectory, 'uploads', 'request-File123');
      await mkdir(staleStaging, { recursive: true, mode: 0o700 });
      await mkdir(retainedDirectory, { recursive: true, mode: 0o700 });
      await writeFile(path.join(staleStaging, 'partial-upload'), 'abandoned multipart file', { mode: 0o600 });
      await writeFile(path.join(retainedDirectory, 'keep'), 'unrelated directory', { mode: 0o600 });
      await writeFile(retainedFile, 'ordinary file', { mode: 0o600 });
      engine = createKnowledgeEngine(collections);
      await engine.initialize();
      await assert.rejects(readFile(path.join(staleStaging, 'partial-upload')), { code: 'ENOENT' });
      assert.equal(await readFile(path.join(retainedDirectory, 'keep'), 'utf8'), 'unrelated directory');
      assert.equal(await readFile(retainedFile, 'utf8'), 'ordinary file');
      const resumed = await collections.knowledgeBases.findOne({ _id: kbA, ownerId: ownerA });
      assert.equal(resumed?.rebuildIntent, undefined, 'Intent must finish before restored task dispatch begins');
      assert.notEqual(resumed?.fingerprint, oldBase!.fingerprint);
      const tasks = await collections.documents.find({ ownerId: ownerA, knowledgeBaseId: kbA }).toArray();
      assert.ok(tasks.every(document => document.indexTask?.runId === runId || document.status === 'ready' && document.revision !== before.find(previous => previous._id === document._id)!.revision));
      for (const document of before) await ready(document._id, document.revision!);
      assert.ok((await engine.search(ownerA, { knowledgeBaseIds: [kbA], query: '监测频次', maxTokens: 12000 })).results.length);
    });

    await t.test('deletion removes original, artifact, lexical and vector visibility', async () => {
      await engine.removeDocument(ownerA, tableDocument._id);
      assert.equal(await collections.documents.findOne({ _id: tableDocument._id }), null);
      const result = await engine.search(ownerA, { knowledgeBaseIds: [kbA], documentIds: [tableDocument._id], query: 'PM2.5' });
      assert.equal(result.results.length, 0);
      assert.ok(await collections.documents.findOne({ _id: secretDocument._id, ownerId: ownerB }));
    });
    await t.test('automatic PDF ingestion runs fast, structure and OCR paths through durable publication', async () => {
      const fixtures = [
        { originalname: 'simple.pdf', buffer: simpleDigitalPdf(), parser: 'pdfjs', ocr: false },
        { originalname: 'table.pdf', buffer: digitalPdf(), parser: 'docling', ocr: false },
        { originalname: 'scanned.pdf', buffer: scannedPdf(), parser: 'docling', ocr: true },
      ];
      const uploaded = await engine.upload(ownerA, kbA, fixtures.map(file => ({ ...file, size: file.buffer.length, mimetype: 'application/pdf' })), air);
      for (const document of uploaded) allDocumentIds.add(document.id);
      try {
        for (let index = 0; index < uploaded.length; index++) {
          const document = await ready(uploaded[index].id);
          assert.equal(document.parser, fixtures[index].parser);
          assert.ok(document.artifactPath);
          const manifest = JSON.parse(await readFile(document.artifactPath!, 'utf8'));
          assert.equal(manifest.pageCount, 1);
          assert.equal(Boolean(manifest.parserCapabilities?.ocrUsed), fixtures[index].ocr);
          if (index > 0) assert.ok(manifest.blocks.some((block: { rows?: string[][] }) =>
            block.rows?.some(row => row.includes('PM2.5') && row.includes('75') && row.includes('35'))));
        }
        const table = await collections.documents.findOne({ _id: uploaded[1].id, ownerId: ownerA });
        const cachePath = path.join(path.dirname(table!.artifactPath!), 'parsed.json');
        const before = (await stat(cachePath)).mtimeMs;
        await engine.reindex(ownerA, table!._id);
        await ready(table!._id, table!.revision!);
        assert.equal((await stat(cachePath)).mtimeMs, before, 'PDF reindex should reuse the completed structure cache');
      } finally {
        for (const document of uploaded) await engine.removeDocument(ownerA, document.id);
      }
    });
  } finally {
    indexControl.release?.();
    await engine.shutdown();
    for (const ownerId of [ownerA, ownerB]) for (const documentId of allDocumentIds) {
      await fetch(`${config.parserUrl}/vectors/delete`, { method: 'POST', headers: { authorization: `Bearer ${config.internalToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ ownerId, documentId }) }).catch(() => {});
    }
    const vectorCleanupFailure = await cleanupTestVectorSpaces([ownerA, ownerB], config).then(() => null, (error: unknown) => error);
    for (const index of [`${config.lexicalPrefix}_documents`, `${config.lexicalPrefix}_chunks`]) {
      const response = await fetch(`${config.meiliUrl}/indexes/${index}`, { method: 'DELETE', headers: { authorization: `Bearer ${config.meiliKey}` } }).catch(() => null);
      if (response?.ok) {
        const task = await response.json() as { taskUid: number };
        for (let attempt = 0; attempt < 100; attempt++) {
          const result = await fetch(`${config.meiliUrl}/tasks/${task.taskUid}`, { headers: { authorization: `Bearer ${config.meiliKey}` } });
          if ((await result.json() as { status: string }).status === 'succeeded') break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
    }
    await database.dropDatabase().catch(() => {});
    await mongo.close();
    await rm(config.dataDirectory, { recursive: true, force: true });
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const check = createTCPServer();
    check.listen(address.port, '127.0.0.1');
    await once(check, 'listening');
    await new Promise<void>((resolve) => check.close(() => resolve()));
    if (vectorCleanupFailure) throw vectorCleanupFailure;
  }
});
