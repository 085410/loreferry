import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { MongoClient } from 'mongodb';
import type { DocumentRecord, IndexTask } from '../src/server/db.ts';
import type { StageContext, StageResult } from '../src/server/ingestionQueue.ts';

test('durable ingestion scheduling survives restarts, respects stage limits and isolates claims', {
  skip: process.env.LOREFERRY_INTEGRATION_TESTS !== 'true', timeout: 120_000,
}, async t => {
  const overrides = {
    MONGO_DATABASE: `loreferry_test_queue_${randomUUID().replaceAll('-', '')}`,
    LOREFERRY_PARSE_CONCURRENCY: '2', LOREFERRY_EMBEDDING_CONCURRENCY: '2', LOREFERRY_PUBLISH_CONCURRENCY: '1',
    LOREFERRY_TASK_POLL_MS: '50', LOREFERRY_TASK_RETRY_MS: '10', LOREFERRY_TASK_LEASE_MS: '5000',
  };
  const previous = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  const { createIngestionQueue } = await import('../src/server/ingestionQueue.ts');
  const { config } = await import('../src/server/config.ts');
  const { AppError } = await import('../src/server/security.ts');
  const mongo = new MongoClient(config.mongoUrl, { serverSelectionTimeoutMS: 8000 });
  const database = mongo.db(overrides.MONGO_DATABASE);
  const documents = database.collection<DocumentRecord>('documents');
  const queues: Array<ReturnType<typeof createIngestionQueue>> = [];
  const makeQueue = (handler: (context: StageContext) => Promise<StageResult>, blocked = new Set<string>()) => {
    const queue = createIngestionQueue(documents, handler, blocked);
    queues.push(queue); return queue;
  };
  const fixture = (task: IndexTask | undefined, ownerId = 'owner-a', extra: Partial<DocumentRecord> = {}): DocumentRecord => {
    const id = randomUUID(), now = new Date().toISOString();
    return {
      _id: id, ownerId, knowledgeBaseId: 'fixture-kb', categoryId: 'fixture-category', filename: `${id}.txt`,
      filePath: '/unused-queue-fixture.txt', bytes: 10, mimeType: 'text/plain', status: 'pending', chunkCount: 0,
      revision: null, error: null, createdAt: now, updatedAt: now,
      ...(task && { indexTask: task, indexingRunId: task.runId }), ...extra,
    };
  };
  async function eventually(check: () => Promise<boolean>, message: string, timeout = 15_000) {
    const deadline = Date.now() + timeout;
    do { if (await check()) return; await delay(15); } while (Date.now() < deadline);
    assert.fail(message);
  }
  async function completed(count: number, timeout = 15_000) {
    await eventually(async () => await documents.countDocuments({ status: 'ready', indexTask: { $exists: false }, indexingRunId: { $exists: false } }) === count,
      `Expected ${count} completed durable tasks`, timeout);
  }
  async function reset() {
    await Promise.all(queues.splice(0).map(queue => queue.shutdown()));
    await documents.deleteMany({});
  }
  try {
    await mongo.connect();
    await documents.createIndex({ 'indexTask.state': 1, 'indexTask.phase': 1, 'indexTask.retryAt': 1 });

    await t.test('more than 100 accepted tasks persist, stage limits hold and parsing overlaps embedding', async () => {
      const running = { parse: 0, structure: 0, embed: 0, publish: 0 }, maximum = { ...running };
      const calls = new Set<string>();
      let overlap = false;
      const queue = makeQueue(async ({ document, task, signal }) => {
        const key = `${document._id}:${task.phase}`;
        assert.ok(!calls.has(key), `Stage executed twice: ${key}`); calls.add(key);
        running[task.phase]++; maximum[task.phase] = Math.max(maximum[task.phase], running[task.phase]);
        if (running.parse && running.embed) overlap = true;
        try {
          await delay(task.phase === 'parse' ? 10 : 15, undefined, { signal });
          return task.phase === 'parse' ? { next: { phase: 'embed', intermediateBytes: 100 }, document: { status: 'embedding' } }
            : task.phase === 'embed' ? { next: { phase: 'publish' }, document: { status: 'indexing' } }
            : { done: true, document: { status: 'ready', chunkCount: 1, revision: task.runId } };
        } finally { running[task.phase]--; }
      });
      await documents.insertMany(Array.from({ length: 120 }, () => fixture(queue.newTask())));
      assert.equal(await documents.countDocuments({ 'indexTask.state': 'queued' }), 120);
      queue.start(); await completed(120);
      assert.deepEqual(maximum, { parse: config.parseConcurrency, structure: 0, embed: config.embeddingConcurrency, publish: config.publishConcurrency });
      assert.ok(overlap, 'Independent stages should overlap instead of occupying one whole-file slot');
      assert.equal(calls.size, 360);
      await reset();
    });

    await t.test('full structure/OCR slots do not prevent a plain-text document from using the native parser', async () => {
      let releaseStructure!: () => void;
      const structureGate = new Promise<void>(resolve => { releaseStructure = resolve; });
      let entered = 0, finished = 0;
      const queue = makeQueue(async ({ document, task }) => {
        if (task.phase === 'structure') {
          entered++; await structureGate; finished++;
        } else {
          assert.equal(task.phase, 'parse'); assert.equal(document.filename, 'plain.txt');
          assert.equal(finished, 0, 'Plain text must finish while every OCR task is still blocked');
        }
        return { done: true, document: { status: 'ready' } };
      });
      const scans = Array.from({ length: config.structureConcurrency }, () => fixture({ ...queue.newTask(), phase: 'structure' }, 'scan-owner', { filename: 'scan.pdf' }));
      await documents.insertMany(scans); queue.start();
      try {
        await eventually(async () => entered === config.structureConcurrency, 'Structure slots did not fill');
        const plain = fixture(queue.newTask(), 'text-owner', { filename: 'plain.txt' });
        await documents.insertOne(plain); queue.wake();
        await eventually(async () => (await documents.findOne({ _id: plain._id }))?.status === 'ready', 'Blocked OCR tasks consumed the plain-text parser allowance');
        assert.equal(await documents.countDocuments({ 'indexTask.phase': 'structure', 'indexTask.state': 'running' }), config.structureConcurrency);
        assert.equal(finished, 0);
        releaseStructure(); await completed(config.structureConcurrency + 1);
      } finally { releaseStructure(); }
      await reset();
    });

    await t.test('2,000 persisted tasks drain without a 100-task cutoff (scheduler simulation, no file parsing)', async () => {
      // These metadata-only fixtures test queue capacity and task cleanup, not 2,000-file parsing throughput.
      const handled = new Set<string>();
      const queue = makeQueue(async ({ document }) => {
        assert.ok(!handled.has(document._id), 'A simulated task must only complete once');
        handled.add(document._id);
        return { done: true, document: { status: 'ready', chunkCount: 1 } };
      });
      const records = Array.from({ length: 2000 }, (_, index) => fixture(queue.newTask(), `capacity-owner-${index % 4}`));
      await documents.insertMany(records);
      assert.equal(await documents.countDocuments({ 'indexTask.state': 'queued', indexingRunId: { $exists: true } }), 2000);
      queue.start(); await completed(2000, 60_000);
      assert.equal(handled.size, 2000);
      assert.equal(await documents.countDocuments({}), 2000);
      assert.equal(await documents.countDocuments({ $or: [{ indexTask: { $exists: true } }, { indexingRunId: { $exists: true } }] }), 0);
      await reset();
    });

    await t.test('shutdown waits for an in-flight atomic claim and releases its lease without starting a handler', async () => {
      let releaseClaim!: () => void, claimReached!: () => void;
      const released = new Promise<void>(resolve => { releaseClaim = resolve; });
      const reached = new Promise<void>(resolve => { claimReached = resolve; });
      let gated = false, handlerCalls = 0, shutdownReturned = false;
      const delayedCollection = new Proxy(documents, {
        get(target, property) {
          if (property === 'findOneAndUpdate') return async (...args: unknown[]) => {
            const result = await Reflect.apply(target.findOneAndUpdate, target, args);
            const filter = args[0] as Record<string, unknown>;
            if (!gated && result && filter['indexTask.state'] === 'queued') {
              gated = true; claimReached(); await released;
            }
            return result;
          };
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const queue = createIngestionQueue(delayedCollection, async () => {
        handlerCalls++; return { done: true, document: { status: 'ready' } };
      }, new Set());
      queues.push(queue);
      const record = fixture(queue.newTask());
      await documents.insertOne(record); queue.start();
      try {
        await Promise.race([reached, delay(5000, undefined, { ref: false }).then(() => { throw new Error('Claim gate was not reached'); })]);
        const claimed = await documents.findOne({ _id: record._id });
        assert.equal(claimed?.indexTask?.state, 'running');
        assert.ok(claimed?.indexTask?.leaseOwner);
        const stopping = queue.shutdown().then(() => { shutdownReturned = true; });
        await delay(50);
        assert.equal(shutdownReturned, false, 'Shutdown must wait while an atomic claim is returning');
        assert.equal(handlerCalls, 0);
        releaseClaim(); await stopping;
        assert.equal(shutdownReturned, true); assert.equal(handlerCalls, 0);
        const stored = await documents.findOne({ _id: record._id });
        assert.equal(stored?.indexTask?.state, 'queued');
        assert.equal(stored?.indexTask?.leaseOwner, undefined);
        assert.equal(stored?.indexTask?.leaseUntil, undefined);
        assert.equal(stored?.indexTask?.runId, record.indexTask!.runId);
        assert.equal(stored?.indexingRunId, record.indexingRunId);
      } finally { releaseClaim(); await queue.shutdown(); }
      await reset();
    });

    await t.test('shutdown requeues an active stage and a new instance resumes the same durable run', async () => {
      let entered = false;
      const first = makeQueue(async ({ signal }) => {
        entered = true; await delay(30_000, undefined, { signal }); return { done: true, document: { status: 'ready' } };
      });
      const document = fixture({ ...first.newTask(), phase: 'embed', embeddingOffset: 96, pendingRevision: 'resume-revision' });
      await documents.insertOne(document); first.start();
      await eventually(async () => entered, 'First worker did not claim the task');
      await first.shutdown();
      const stored = await documents.findOne({ _id: document._id });
      assert.equal(stored?.indexTask?.state, 'queued');
      assert.equal(stored?.indexTask?.leaseOwner, undefined);
      assert.equal(stored?.indexTask?.leaseUntil, undefined);
      assert.equal(stored?.indexTask?.embeddingOffset, 96);
      const second = makeQueue(async ({ document: resumed, task }) => {
        assert.equal(resumed.ownerId, document.ownerId);
        assert.equal(task.runId, document.indexTask!.runId);
        assert.equal(task.phase, 'embed'); assert.equal(task.embeddingOffset, 96);
        assert.equal(task.pendingRevision, 'resume-revision');
        return { done: true, document: { status: 'ready', revision: task.pendingRevision } };
      });
      second.start(); await completed(1); await reset();
    });

    await t.test('expired leases are recovered while a current lease is left to its owner', async () => {
      const handled = new Set<string>();
      const queue = makeQueue(async ({ document }) => {
        handled.add(document._id); return { done: true, document: { status: 'ready' } };
      });
      const expired = fixture({ ...queue.newTask(), state: 'running', leaseOwner: 'crashed-instance', leaseUntil: new Date(Date.now() - 1000).toISOString() });
      const current = fixture({ ...queue.newTask(), state: 'running', leaseOwner: 'live-instance', leaseUntil: new Date(Date.now() + 60_000).toISOString() });
      await documents.insertMany([expired, current]); queue.start();
      await eventually(async () => handled.has(expired._id), 'Expired lease was not recovered');
      await delay(150); assert.ok(!handled.has(current._id));
      assert.equal((await documents.findOne({ _id: current._id }))?.indexTask?.leaseOwner, 'live-instance');
      await documents.updateOne({ _id: current._id }, { $set: { 'indexTask.leaseUntil': new Date(Date.now() - 1000).toISOString() } });
      queue.wake(); await completed(2); await reset();
    });

    await t.test('owners are served fairly instead of draining the largest owner first', async () => {
      const owners: string[] = [];
      const queue = makeQueue(async ({ document, signal }) => {
        owners.push(document.ownerId); await delay(15, undefined, { signal }); return { done: true, document: { status: 'ready' } };
      });
      await documents.insertMany([
        ...Array.from({ length: 24 }, () => fixture(queue.newTask(), 'owner-a', { createdAt: '2020-01-01T00:00:00.000Z' })),
        ...Array.from({ length: 2 }, () => fixture(queue.newTask(), 'owner-b')),
      ]);
      queue.start(); await completed(26);
      assert.ok(owners.slice(0, 4).includes('owner-b'), 'A smaller owner must receive a slot before the large queue drains');
      assert.equal(owners.filter(owner => owner === 'owner-b').length, 2);
      await reset();
    });

    await t.test('two queue instances claim each persisted document only once', async () => {
      const calls = new Map<string, number>();
      const handler = async ({ document, task, signal, guard }: StageContext): Promise<StageResult> => {
        assert.equal(guard.ownerId, document.ownerId); assert.equal(guard.indexingRunId, task.runId);
        calls.set(document._id, (calls.get(document._id) || 0) + 1);
        await delay(20, undefined, { signal }); return { done: true, document: { status: 'ready' } };
      };
      const first = makeQueue(handler), second = makeQueue(handler);
      await documents.insertMany(Array.from({ length: 48 }, (_, index) => fixture(first.newTask(), `owner-${index % 3}`)));
      first.start(); second.start(); await completed(48);
      assert.equal(calls.size, 48); assert.ok([...calls.values()].every(count => count === 1));
      await reset();
    });

    await t.test('transient errors retry with persisted attempts, permanent errors stop and ready revisions survive failures', async () => {
      const attempts = new Map<string, number[]>();
      const queue = makeQueue(async ({ document, task }) => {
        const seen = attempts.get(document.filename) || []; seen.push(task.attempt); attempts.set(document.filename, seen);
        if (document.filename === 'transient.txt' && task.attempt < 2) throw new AppError('PROVIDER_TIMEOUT', 'Temporary fixture timeout', 503);
        if (document.filename === 'exhausted.txt') throw new AppError('PROVIDER_UNAVAILABLE', 'Temporary fixture failure', 503);
        if (document.filename === 'permanent.txt' || document.filename === 'old-ready.txt') throw Object.assign(new Error('raw parser implementation detail'), { code: 'FAST_PDF_PASSWORD_PROTECTED' });
        return { done: true, document: { status: 'ready' } };
      });
      const transient = fixture(queue.newTask(), 'owner-a', { filename: 'transient.txt' });
      const exhausted = fixture(queue.newTask(), 'owner-a', { filename: 'exhausted.txt' });
      const permanent = fixture(queue.newTask(), 'owner-b', { filename: 'permanent.txt' });
      const oldReady = fixture(queue.newTask(true), 'owner-b', { filename: 'old-ready.txt', status: 'ready', revision: 'old-revision' });
      await documents.insertMany([transient, exhausted, permanent, oldReady]); queue.start();
      await eventually(async () => await documents.countDocuments({ indexTask: { $exists: true } }) === 0, 'Error handling did not settle');
      assert.deepEqual(attempts.get('transient.txt'), [0, 1, 2]);
      assert.deepEqual(attempts.get('exhausted.txt'), [0, 1, 2, 3, 4]);
      assert.deepEqual(attempts.get('permanent.txt'), [0]);
      assert.deepEqual(attempts.get('old-ready.txt'), [0]);
      const records = await documents.find().toArray();
      assert.equal(records.find(record => record._id === transient._id)?.status, 'ready');
      assert.equal(records.find(record => record._id === exhausted._id)?.status, 'error');
      assert.equal(records.find(record => record._id === permanent._id)?.error, 'PDF 需要密码，请解密后重新上传。');
      assert.equal(records.find(record => record._id === oldReady._id)?.status, 'ready');
      assert.equal(records.find(record => record._id === oldReady._id)?.revision, 'old-revision');
      assert.equal(records.find(record => record._id === exhausted._id)?.lastIngestionError?.code, 'PROVIDER_UNAVAILABLE');
      assert.equal(records.find(record => record._id === exhausted._id)?.lastIngestionError?.phase, 'parse');
      assert.equal(records.find(record => record._id === exhausted._id)?.lastIngestionError?.attempt, 5);
      assert.equal(records.find(record => record._id === transient._id)?.lastIngestionError, undefined);
      assert.equal(records.find(record => record._id === permanent._id)?.lastIngestionError?.code, 'FAST_PDF_PASSWORD_PROTECTED');
      assert.ok(!JSON.stringify(records.map(record => record.lastIngestionError)).includes('raw parser implementation detail'));
      assert.ok(records.every(record => !record.indexingRunId));
      await reset();
    });

    await t.test('enqueue checks ownership and duplicate runs, and resumes a ready revision without hiding it', async () => {
      const blocked = new Set(['fixture-kb']);
      const queue = makeQueue(async () => ({ done: true, document: { status: 'ready' } }), blocked);
      const record = fixture(undefined, 'owner-private', { status: 'ready', revision: 'usable-revision' });
      await documents.insertOne(record);
      await assert.rejects(queue.enqueue('another-owner', record._id), (error: unknown) => error instanceof AppError && error.code === 'DOCUMENT_NOT_FOUND');
      await queue.enqueue(record.ownerId, record._id);
      await assert.rejects(queue.enqueue(record.ownerId, record._id), (error: unknown) => error instanceof AppError && error.code === 'INDEX_ALREADY_RUNNING');
      const queued = await documents.findOne({ _id: record._id });
      assert.equal(queued?.status, 'ready'); assert.equal(queued?.revision, 'usable-revision');
      assert.equal(queued?.indexTask?.preserveReady, true);
      blocked.clear(); queue.start(); await completed(1); await reset();
    });

    await t.test('cancelled deletion cannot write a late result or resurrect a removed document', async () => {
      let entered = false, aborted = false;
      const queue = makeQueue(async ({ signal }) => {
        entered = true;
        try { await delay(30_000, undefined, { signal }); }
        catch { aborted = true; }
        // Simulate a library which returns after cancellation instead of rejecting.
        return { done: true, document: { status: 'ready', revision: 'must-not-publish' } };
      });
      const record = fixture(queue.newTask()); await documents.insertOne(record); queue.start();
      await eventually(async () => entered, 'Deletion fixture did not start');
      await documents.updateOne({ _id: record._id, ownerId: record.ownerId }, { $set: { status: 'deleting', deleteRequested: true } });
      await queue.cancel(record._id); assert.ok(aborted);
      const deleting = await documents.findOne({ _id: record._id });
      assert.equal(deleting?.status, 'deleting'); assert.notEqual(deleting?.revision, 'must-not-publish');
      await documents.deleteOne({ _id: record._id, ownerId: record.ownerId });
      queue.wake(); await delay(150);
      assert.equal(await documents.countDocuments({ _id: record._id }), 0);
      await reset();
    });
  } finally {
    await Promise.all(queues.map(queue => queue.shutdown()));
    try { await database.dropDatabase(); } finally { await mongo.close(); }
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
