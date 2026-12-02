import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createServer as createTCPServer } from 'node:net';
import type { Socket } from 'node:net';
import { mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { DocumentRecord, IndexTask, KnowledgeBaseRecord } from '../src/server/db.ts';
import type { KnowledgeManifest, ParsedDocument } from '../src/core/manifest.ts';
import type { Provider } from '../src/shared/types.ts';
import { createIngestionStages } from '../src/server/ingestionStages.ts';
import type { StageContext, StageResult } from '../src/server/ingestionQueue.ts';
import { AppError } from '../src/server/security.ts';

const errorCode = (expected: string) => (error: unknown) => error instanceof AppError && error.code === expected;

/** One page with a full-page raster, generated locally without an OCR dependency. */
function scannedPdf(): Buffer {
  const content = 'q 612 0 0 792 0 0 cm /Im0 Do Q';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
    '<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length 3 >>\nstream\n80>\nendstream',
  ];
  const parts = [Buffer.from('%PDF-1.4\n')], offsets = [0];
  let offset = parts[0].length;
  for (const [index, object] of objects.entries()) {
    offsets.push(offset);
    const part = Buffer.from(`${index + 1} 0 obj\n${object}\nendobj\n`);
    parts.push(part); offset += part.length;
  }
  return Buffer.concat([...parts, Buffer.from(`xref\n0 ${offsets.length}\n0000000000 65535 f \n${offsets.slice(1).map(value => `${String(value).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`)]);
}

const recoveredPdf = (): ParsedDocument => ({
  title: '扫描企业资料', text: '企业扫描资料：监测记录每月留存。', sourceHash: '', parserName: 'docling', parserVersion: 'fixture',
  pageCount: 1, capabilities: ['physicalPages', 'ocr'], limitations: [],
  blocks: [{ id: 'ocr-page-1', kind: 'paragraph', text: '企业扫描资料：监测记录每月留存。', sectionId: 'section-0', sectionPath: [], start: 0, end: 20, pageStart: 1, pageEnd: 1 }],
});

test('durable ingestion stages use isolated cache, checkpoints and publication', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'loreferry-ingestion-stages-'));
  const priorPrivate = process.env.LOREFERRY_ALLOW_PRIVATE_PROVIDERS;
  const sockets = new Set<Socket>();
  let requests = 0;
  let requestHook: (() => void) | undefined;
  const server = createServer(async (request, response) => {
    try {
      const parts: Buffer[] = [];
      for await (const part of request) parts.push(Buffer.from(part));
      const body = JSON.parse(Buffer.concat(parts).toString()) as { model: string; input: string[] };
      assert.equal(request.url, '/v1/embeddings');
      assert.equal(request.headers.authorization, 'Bearer isolated-test-key');
      requests++;
      requestHook?.();
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ model: body.model, data: body.input.map((_, index) => ({ index, embedding: [1, index + 1, 0] })) }));
    } catch { response.writeHead(500).end(); }
  });
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  process.env.LOREFERRY_ALLOW_PRIVATE_PROVIDERS = 'true';

  async function fixture(options: { owner?: string; id?: string; paragraphs?: number; preserveReady?: boolean; filename?: string; source?: Buffer } = {}) {
    const owner = options.owner ?? `owner-${randomUUID()}`;
    const id = options.id ?? randomUUID();
    const stamp = new Date().toISOString();
    const source = options.source ?? Buffer.from(Array.from({ length: options.paragraphs ?? 4 }, (_, index) =>
      `第${index}条：企业污染物监测记录必须保留原始数值、单位与监测日期，用于检索和审核。`).join('\n\n'));
    const provider: Provider = { id: 'isolated-provider', kind: 'openai', name: 'Isolated embedding stub',
      baseUrl: `http://127.0.0.1:${port}/v1`, hasKey: true,
      models: [{ id: 'vector-test', kind: 'embedding', source: 'manual', dimensions: 3 }], createdAt: stamp, updatedAt: stamp };
    const base = { _id: `kb-${owner}`, ownerId: owner, name: 'Fixture', description: '',
      embeddingModel: { providerId: provider.id, modelId: 'vector-test' }, fingerprint: 'fingerprint-fixture',
      dimensions: 3, chunkSize: 80, chunkOverlap: 8, enhancedParsing: false, createdAt: stamp, updatedAt: stamp } as KnowledgeBaseRecord;
    const privateDirectory = (ownerId: string, documentId: string, kind: 'originals' | 'artifacts') => path.join(directory, ownerId, documentId, kind);
    const filename = options.filename ?? 'fixture.md';
    let document: DocumentRecord = { _id: id, ownerId: owner, knowledgeBaseId: base._id, categoryId: 'category', filename,
      bytes: source.length, mimeType: filename.endsWith('.pdf') ? 'application/pdf' : 'text/markdown', filePath: path.join(privateDirectory(owner, id, 'originals'), `source${path.extname(filename)}`),
      status: options.preserveReady ? 'ready' : 'pending', chunkCount: 0, revision: options.preserveReady ? 'old-revision' : null,
      error: null, createdAt: stamp, updatedAt: stamp };
    let task: IndexTask = { runId: randomUUID(), phase: 'parse', state: 'queued', attempt: 0, retryAt: stamp, createdAt: stamp,
      preserveReady: options.preserveReady ?? false };
    const published: Array<{ ownerId: string; documentId: string; revision: string; offset: number; count: number }> = [];
    const deleted: Array<{ ownerId: string; documentId: string; revision: string }> = [];
    const dimensionWrites: number[] = [];
    const artifactFile = (doc: DocumentRecord, revision: string) => path.join(privateDirectory(doc.ownerId, doc._id, 'artifacts'), `${revision}.json`);
    const deps: Parameters<typeof createIngestionStages>[0] = {
      getModel: async (ownerId, kbId) => {
        assert.equal(ownerId, owner); assert.equal(kbId, base._id);
        return { knowledgeBase: base, provider, key: 'isolated-test-key', dimensions: base.dimensions };
      },
      directory: privateDirectory, artifactFile,
      writeArtifact: async (doc, manifest) => {
        const target = artifactFile(doc, manifest.retrievalRevision);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, JSON.stringify(manifest));
        return target;
      },
      parsePdf: async () => { throw new Error('Markdown must not call the PDF service'); },
      setDimensions: async (doc, fingerprint, dimensions) => {
        assert.equal(doc.ownerId, owner); assert.equal(fingerprint, base.fingerprint);
        dimensionWrites.push(dimensions);
      },
      publishChunks: async (doc, manifest, offset, vectors) => {
        published.push({ ownerId: doc.ownerId, documentId: doc._id, revision: manifest.retrievalRevision, offset, count: vectors.length });
      },
      publishDocument: async (doc, manifest) => {
        published.push({ ownerId: doc.ownerId, documentId: doc._id, revision: manifest.retrievalRevision, offset: -1, count: 0 });
      },
      deleteRevision: async (ownerId, documentId, revision) => { deleted.push({ ownerId, documentId, revision }); },
    };
    await mkdir(path.dirname(document.filePath), { recursive: true });
    await writeFile(document.filePath, source);
    let stages = createIngestionStages(deps);
    const context = (signal = new AbortController().signal): StageContext => ({ document: { ...document, indexTask: task }, task, signal,
      guard: { _id: document._id, ownerId: document.ownerId } });
    const advance = (result: StageResult) => {
      document = { ...document, ...result.document };
      task = { ...task, ...result.next };
    };
    return { base, deps, provider, published, deleted, dimensionWrites, privateDirectory, artifactFile,
      get document() { return document; }, get task() { return task; }, get stages() { return stages; },
      context, advance, replaceTask: (value: IndexTask) => { task = value; },
      restart: () => { stages = createIngestionStages(deps); },
      manifest: async () => JSON.parse(await readFile(artifactFile(document, task.pendingRevision!), 'utf8')) as KnowledgeManifest,
      work: () => path.join(privateDirectory(owner, id, 'artifacts'), `work-${task.runId}`),
    };
  }

  try {
    await t.test('PDF preflight persists a separate structure phase without calling Docling in a fast parser slot', async () => {
      const item = await fixture({ filename: 'scan.pdf', source: scannedPdf() });
      let calls = 0;
      item.deps.parsePdf = async (_buffer, filename) => { calls++; assert.equal(filename, 'scan.pdf'); return recoveredPdf(); };
      const routed = await item.stages.handle(item.context());
      assert.equal(calls, 0);
      assert.equal(routed.next?.phase, 'structure');
      assert.equal(routed.next?.fingerprint, item.base.fingerprint);
      assert.equal(routed.document?.status, 'parsing');
      assert.equal(routed.next?.pendingRevision, undefined);
      const cache = path.join(item.privateDirectory(item.document.ownerId, item.document._id, 'artifacts'), 'parsed.json');
      await assert.rejects(stat(cache), { code: 'ENOENT' });
      item.advance(routed); item.restart();
      item.advance(await item.stages.handle(item.context()));
      assert.equal(calls, 1); assert.equal(item.task.phase, 'embed');
      assert.equal(item.task.fingerprint, item.base.fingerprint);
      assert.equal((await item.manifest()).parserName, 'docling');
      assert.match((await item.manifest()).chunks[0].rawText, /监测记录/);
      assert.equal(JSON.parse(await readFile(cache, 'utf8')).parsed.parserName, 'docling');

      // Once parsed successfully, a later model rebuild reuses the same result in the fast slot.
      await utimes(cache, 1000, 1000);
      item.base.fingerprint = 'new-space-after-ocr';
      item.replaceTask({ ...item.task, runId: randomUUID(), phase: 'parse', fingerprint: undefined, pendingRevision: undefined });
      item.advance(await item.stages.handle(item.context()));
      assert.equal(calls, 1); assert.equal(item.task.phase, 'embed');
      assert.equal(item.task.fingerprint, 'new-space-after-ocr');
      assert.equal((await stat(cache)).mtimeMs, 1000000);
    });

    await t.test('the structure stage retains parser completeness checks and does not silently fall back on service failure', async () => {
      const item = await fixture({ filename: 'scan.pdf', source: scannedPdf(), preserveReady: true });
      const routed = await item.stages.handle(item.context());
      assert.equal(routed.document?.status, 'ready');
      item.advance(routed);
      item.deps.parsePdf = async () => ({ ...recoveredPdf(), pageCount: 2 });
      await assert.rejects(item.stages.handle(item.context()), /PDF_STRUCTURED_PARSE_INCOMPLETE/);
      item.deps.parsePdf = async () => { throw new AppError('STRUCTURED_PARSER_UNAVAILABLE', 'Parser fixture unavailable', 503); };
      await assert.rejects(item.stages.handle(item.context()), errorCode('STRUCTURED_PARSER_UNAVAILABLE'));
      assert.equal(item.task.phase, 'structure');
      assert.equal(item.document.revision, 'old-revision');
      assert.equal(item.published.length, 0);
    });

    await t.test('parse cache survives a new run and changed embedding fingerprint without re-parsing', async () => {
      const item = await fixture();
      item.advance(await item.stages.handle(item.context()));
      const first = await item.manifest();
      const cached = path.join(item.privateDirectory(item.document.ownerId, item.document._id, 'artifacts'), 'parsed.json');
      await utimes(cached, 1000, 1000);
      item.base.fingerprint = 'changed-space';
      item.replaceTask({ ...item.task, runId: randomUUID(), phase: 'parse', fingerprint: undefined, pendingRevision: undefined });
      item.restart();
      item.advance(await item.stages.handle(item.context()));
      assert.equal((await stat(cached)).mtimeMs, 1000000);
      assert.notEqual((await item.manifest()).retrievalRevision, first.retrievalRevision);
      assert.equal(item.task.fingerprint, 'changed-space');
    });

    await t.test('checkpoint resumes remaining embedding batches without republishing ready metadata early', async () => {
      const item = await fixture({ paragraphs: 160, preserveReady: true });
      item.advance(await item.stages.handle(item.context()));
      const manifest = await item.manifest();
      assert.ok(manifest.chunks.length > 64);
      const initialRequests = requests;
      item.advance(await item.stages.handle(item.context()));
      assert.equal(item.task.embeddingOffset, 64);
      assert.equal(item.document.revision, 'old-revision');
      assert.equal(item.document.status, 'ready');
      item.restart();
      while (item.task.phase === 'embed') item.advance(await item.stages.handle(item.context()));
      assert.equal(requests - initialRequests, Math.ceil(manifest.chunks.length / 64));
      assert.equal(item.published.length, 0);
      let result: StageResult;
      do { result = await item.stages.handle(item.context()); if (!result.done) item.advance(result); } while (!result.done);
      assert.equal(item.document.revision, 'old-revision');
      assert.deepEqual(item.deleted, []);
      assert.equal(result.document?.revision, manifest.retrievalRevision);
      assert.equal(result.document?.status, 'ready');
      assert.ok(item.published.every(row => row.ownerId === item.document.ownerId && row.documentId === item.document._id));
      // The Mongo compare-and-set is outside this stage. Cleanup must wait for it.
      item.advance(result);
      await result.afterCommit?.();
      assert.deepEqual(item.deleted, [{ ownerId: item.document.ownerId, documentId: item.document._id, revision: 'old-revision' }]);
      await assert.rejects(stat(item.work()), { code: 'ENOENT' });
    });

    await t.test('completed batch written before a lost Mongo checkpoint is reused on restart', async () => {
      const item = await fixture();
      item.advance(await item.stages.handle(item.context()));
      const start = requests;
      const completed = await item.stages.handle(item.context());
      // Simulate power loss between atomic offset.json rename and task CAS.
      item.restart();
      const recovered = await item.stages.handle(item.context());
      assert.equal(requests - start, 1, 'replaying a completed durable batch must not bill the model twice');
      assert.deepEqual(recovered.next, completed.next);
    });

    await t.test('wrong-revision or malformed embedding checkpoints are recomputed', async () => {
      const item = await fixture();
      item.advance(await item.stages.handle(item.context()));
      const first = requests;
      await item.stages.handle(item.context());
      const file = path.join(item.work(), '0.json');
      const saved = JSON.parse(await readFile(file, 'utf8'));
      await writeFile(file, JSON.stringify({ ...saved, revision: 'wrong-revision' }));
      item.restart();
      await item.stages.handle(item.context());
      assert.equal(requests - first, 2);
      await writeFile(file, JSON.stringify({ ...saved, vectors: saved.vectors.map(() => [0, 0, 0]) }));
      item.restart();
      await item.stages.handle(item.context());
      assert.equal(requests - first, 3);
      assert.equal(JSON.parse(await readFile(file, 'utf8')).revision, item.task.pendingRevision);
    });

    await t.test('publication refuses a checkpoint for another revision', async () => {
      const item = await fixture();
      item.advance(await item.stages.handle(item.context()));
      item.advance(await item.stages.handle(item.context()));
      const file = path.join(item.work(), '0.json');
      const saved = JSON.parse(await readFile(file, 'utf8'));
      await writeFile(file, JSON.stringify({ ...saved, revision: 'wrong-revision' }));
      await assert.rejects(item.stages.handle(item.context()), errorCode('ARTIFACT_INVALID'));
      assert.deepEqual(item.published, []);
    });

    await t.test('model fingerprint change blocks cached vectors before any publication', async () => {
      const item = await fixture();
      item.advance(await item.stages.handle(item.context()));
      item.advance(await item.stages.handle(item.context()));
      item.base.fingerprint = 'different-space';
      const before = requests;
      await assert.rejects(item.stages.handle(item.context()), errorCode('KNOWLEDGE_BASE_CONFLICT'));
      assert.equal(requests, before);
      assert.deepEqual(item.published, []);
    });

    await t.test('a copied manifest from another owner is rejected even with the same document ID', async () => {
      const sharedId = randomUUID();
      const a = await fixture({ owner: `a-${randomUUID()}`, id: sharedId });
      const b = await fixture({ owner: `b-${randomUUID()}`, id: sharedId });
      a.advance(await a.stages.handle(a.context()));
      const manifest = await a.manifest();
      await mkdir(path.dirname(b.artifactFile(b.document, manifest.retrievalRevision)), { recursive: true });
      await writeFile(b.artifactFile(b.document, manifest.retrievalRevision), JSON.stringify(manifest));
      b.replaceTask({ ...b.task, phase: 'embed', pendingRevision: manifest.retrievalRevision, fingerprint: b.base.fingerprint });
      const before = requests;
      await assert.rejects(b.stages.handle(b.context()), errorCode('ARTIFACT_INVALID'));
      assert.equal(requests, before);
      assert.deepEqual(b.published, []);
    });

    await t.test('abort during embedding does not commit a batch or dimensions', async () => {
      const item = await fixture();
      item.advance(await item.stages.handle(item.context()));
      const controller = new AbortController();
      requestHook = () => controller.abort();
      try { await assert.rejects(item.stages.handle(item.context(controller.signal))); }
      finally { requestHook = undefined; }
      assert.deepEqual(item.dimensionWrites, []);
      await assert.rejects(stat(path.join(item.work(), '0.json')), { code: 'ENOENT' });
    });

    await t.test('failure removes only pending revision and retains previously ready revision', async () => {
      const item = await fixture({ preserveReady: true });
      item.advance(await item.stages.handle(item.context()));
      item.advance(await item.stages.handle(item.context()));
      const pending = item.task.pendingRevision!;
      await item.stages.failed(item.document, item.task);
      assert.deepEqual(item.deleted, [{ ownerId: item.document.ownerId, documentId: item.document._id, revision: pending }]);
      assert.equal(item.document.revision, 'old-revision');
      await assert.rejects(stat(item.work()), { code: 'ENOENT' });
    });
  } finally {
    if (priorPrivate === undefined) delete process.env.LOREFERRY_ALLOW_PRIVATE_PROVIDERS;
    else process.env.LOREFERRY_ALLOW_PRIVATE_PROVIDERS = priorPrivate;
    const closed = once(server, 'close');
    server.close();
    for (const socket of sockets) socket.destroy();
    await closed;
    const portCheck = createTCPServer();
    portCheck.listen(port, '127.0.0.1');
    await once(portCheck, 'listening');
    await new Promise<void>(resolve => portCheck.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
