import { randomUUID } from 'node:crypto';
import type { Collection, Filter } from 'mongodb';
import type { DocumentRecord, IndexTask } from './db.ts';
import { config } from './config.ts';
import { AppError } from './security.ts';
import { ProviderError } from './providers.ts';

export type StageResult = {
  next?: Partial<IndexTask>;
  document?: Partial<DocumentRecord>;
  done?: boolean;
  afterCommit?: () => Promise<void>;
};
export type StageContext = { document: DocumentRecord; task: IndexTask; signal: AbortSignal; guard: Filter<DocumentRecord> };
const time = () => new Date().toISOString();
const transientCodes = new Set(['PROVIDER_UNAVAILABLE', 'PROVIDER_TIMEOUT', 'PROVIDER_DNS_FAILED', 'PROVIDER_RATE_LIMITED',
  'VECTOR_STORE_UNAVAILABLE', 'VECTOR_STORE_TIMEOUT', 'LEXICAL_UNAVAILABLE', 'LEXICAL_INDEX_TIMEOUT', 'LEXICAL_INDEX_FAILED',
  'STRUCTURED_PARSER_UNAVAILABLE', 'DOCLING_PARSE_QUEUE_FULL', 'DOCLING_RESOURCE_PRESSURE', 'DOCLING_WORKER_FAILED', 'DOCLING_PARSE_TIMEOUT']);

export function indexingErrorMessage(error: unknown): string {
  if (error instanceof AppError || error instanceof ProviderError) return error.message;
  const code = error && typeof error === 'object' && 'code' in error ? error.code : '';
  const messages: Record<string, string> = {
    FAST_PDF_PASSWORD_PROTECTED: 'PDF 需要密码，请解密后重新上传。',
    FAST_PDF_INVALID_CONTENT: 'PDF 内容损坏或文字编码无效，请检查原文件。',
    FAST_PDF_OPEN_FAILED: 'PDF 无法打开，请检查原文件。',
    PDF_TOO_MANY_PAGES: 'PDF 页数超过处理上限，请拆分后上传。',
    DOCUMENT_TEXT_TOO_LARGE: '文件提取的文字过多，请拆分后上传。',
    PDF_PAGE_COMPLEXITY_LIMIT: 'PDF 单页内容超过处理上限，请检查或拆分原文件。',
    PDF_STRUCTURED_PARSE_INCOMPLETE: '文件部分页面未能完整解析，可重新处理或检查原文件。',
    PDF_STRUCTURED_PARSER_REQUIRED: '该文件需要结构或文字识别服务，请稍后重试。',
  };
  return typeof code === 'string' && messages[code] ? messages[code] : '文档处理失败，请检查格式、模型配置后重试。';
}

/** Documents contain their own durable task: accepting a document and its task is one Mongo write.
 * Claims are leased, stage transitions use compare-and-set, and every write remains owner scoped.
 * Metadata mutations elsewhere still require the application's single API process.
 */
export function createIngestionQueue(documents: Collection<DocumentRecord>, handle: (context: StageContext) => Promise<StageResult>, blockedBases: Set<string>, failed?: (document: DocumentRecord, task: IndexTask) => Promise<void>) {
  const instanceId = randomUUID();
  const active = new Map<string, { controller: AbortController; done: Promise<void>; phase: IndexTask['phase'] }>();
  const served = new Map<string, number>();
  const limits = { parse: config.parseConcurrency, structure: config.structureConcurrency, embed: config.embeddingConcurrency, publish: config.publishConcurrency };
  let closing = false;
  let pumping = false;
  let pumpDone: Promise<void> = Promise.resolve();
  let timer: ReturnType<typeof setInterval> | undefined;

  function newTask(preserveReady = false): IndexTask {
    return { runId: randomUUID(), phase: 'parse', state: 'queued', attempt: 0, retryAt: time(), createdAt: time(), preserveReady };
  }

  async function enqueue(ownerId: string, documentId: string): Promise<void> {
    if (closing) throw new AppError('SERVICE_STOPPING', '服务正在停止。', 503);
    const current = await documents.findOne({ _id: documentId, ownerId, deleteRequested: { $ne: true } });
    if (!current) throw new AppError('DOCUMENT_NOT_FOUND', '文件不存在。', 404);
    const task = newTask(current.status === 'ready' && Boolean(current.revision));
    const previous = await documents.findOneAndUpdate({ _id: documentId, ownerId, deleteRequested: { $ne: true }, indexingRunId: { $exists: false } },
      { $set: { indexTask: task, indexingRunId: task.runId, error: null, updatedAt: time() } }, { returnDocument: 'before' });
    if (!previous) {
      if (!await documents.findOne({ _id: documentId, ownerId, deleteRequested: { $ne: true } })) throw new AppError('DOCUMENT_NOT_FOUND', '文件不存在。', 404);
      throw new AppError('INDEX_ALREADY_RUNNING', '该文件已有索引任务。', 409);
    }
    wake();
  }

  async function execute(document: DocumentRecord, guard: Filter<DocumentRecord>, controller: AbortController): Promise<void> {
    const task = document.indexTask!;
    let heartbeatBusy = false;
    const heartbeat = setInterval(() => {
      if (heartbeatBusy || controller.signal.aborted) return;
      heartbeatBusy = true;
      void documents.updateOne(guard, { $set: { 'indexTask.leaseUntil': new Date(Date.now() + config.taskLeaseMs).toISOString() } })
        .then(result => { if (!result.matchedCount) controller.abort(); }, () => { controller.abort(); })
        .finally(() => { heartbeatBusy = false; });
    }, Math.max(1000, Math.floor(config.taskLeaseMs / 3)));
    heartbeat.unref();
    try {
      const owned = await documents.updateOne(guard, { $set: { updatedAt: time(), ...(!task.preserveReady && { status: task.phase === 'parse' || task.phase === 'structure' ? 'parsing' : task.phase === 'embed' ? 'embedding' : 'indexing' }) } });
      if (!owned.matchedCount) { controller.abort(); controller.signal.throwIfAborted(); }
      const result = await handle({ document, task, signal: controller.signal, guard });
      controller.signal.throwIfAborted();
      if (result.done) {
        const committed = await documents.updateOne(guard, { $set: { ...result.document, error: null, updatedAt: time() }, $unset: { indexTask: '', indexingRunId: '', lastIngestionError: '' } });
        if (committed.matchedCount) await result.afterCommit?.();
      } else {
        const next = { ...task, ...result.next, state: 'queued' as const, attempt: 0, retryAt: time() };
        delete next.leaseOwner; delete next.leaseUntil;
        await documents.updateOne(guard, { $set: { ...result.document, indexTask: next, updatedAt: time() } });
      }
    } catch (error) {
      if (closing || controller.signal.aborted) {
        await documents.updateOne(guard, { $set: { 'indexTask.state': 'queued', 'indexTask.retryAt': time(), updatedAt: time() },
          $unset: { 'indexTask.leaseOwner': '', 'indexTask.leaseUntil': '' } }).catch(() => {});
      } else {
        const candidate = error && typeof error === 'object' && 'code' in error ? error.code : '';
        // Persist safe diagnostics, never raw upstream errors, URLs or credentials.
        const failure = { code: typeof candidate === 'string' && /^[A-Z0-9_]{1,100}$/.test(candidate) ? candidate : 'INGESTION_FAILED', phase: task.phase, attempt: task.attempt + 1, at: time() };
        if (typeof candidate === 'string' && transientCodes.has(candidate) && task.attempt < 4) {
          const delay = Math.min(60000, config.taskRetryMs * 2 ** task.attempt) * (1 + Math.random() * 0.2);
          await documents.updateOne(guard, { $set: { 'indexTask.state': 'queued', 'indexTask.attempt': task.attempt + 1,
            'indexTask.retryAt': new Date(Date.now() + delay).toISOString(), lastIngestionError: failure, updatedAt: time() }, $unset: { 'indexTask.leaseOwner': '', 'indexTask.leaseUntil': '' } });
        } else {
          const result = await documents.updateOne(guard, { $set: { status: task.preserveReady ? 'ready' : 'error', error: indexingErrorMessage(error), lastIngestionError: failure, updatedAt: time() },
            $unset: { indexTask: '', indexingRunId: '' } });
          if (result.matchedCount) await failed?.(document, task).catch(() => {});
        }
      }
    } finally {
      clearInterval(heartbeat);
    }
  }

  async function pump(): Promise<void> {
    if (closing || pumping) return;
    pumping = true;
    let finishPump!: () => void;
    pumpDone = new Promise<void>(resolve => { finishPump = resolve; });
    try {
      await documents.updateMany({ 'indexTask.state': 'running', 'indexTask.leaseUntil': { $lt: time() }, deleteRequested: { $ne: true } },
        { $set: { 'indexTask.state': 'queued', 'indexTask.retryAt': time() }, $unset: { 'indexTask.leaseOwner': '', 'indexTask.leaseUntil': '' } });
      for (const phase of ['publish', 'embed', 'structure', 'parse'] as const) {
        if (phase === 'parse' || phase === 'structure') {
          const buffered = await documents.aggregate<{ count: number; bytes: number }>([
            { $match: { 'indexTask.phase': { $in: ['embed', 'publish'] }, deleteRequested: { $ne: true } } },
            { $group: { _id: null, count: { $sum: 1 }, bytes: { $sum: '$indexTask.intermediateBytes' } } },
          ]).next();
          if (buffered && (buffered.count >= config.maxIntermediateDocuments || buffered.bytes >= config.maxIntermediateBytes)) continue;
        }
        while (!closing && [...active.values()].filter(job => job.phase === phase).length < limits[phase]) {
          const filter: Filter<DocumentRecord> = { 'indexTask.phase': phase, 'indexTask.state': 'queued', 'indexTask.retryAt': { $lte: time() }, deleteRequested: { $ne: true },
            ...(blockedBases.size ? { knowledgeBaseId: { $nin: [...blockedBases] } } : {}), ...(active.size ? { _id: { $nin: [...active.keys()] } } : {}) };
          const candidates = await documents.aggregate<{ _id: string; documentId: string }>([
            { $match: filter }, { $sort: { 'indexTask.retryAt': 1, createdAt: 1, _id: 1 } }, { $group: { _id: '$ownerId', documentId: { $first: '$_id' } } }, { $limit: 100 },
          ]).toArray();
          candidates.sort((a, b) => (served.get(a._id) ?? 0) - (served.get(b._id) ?? 0));
          const candidate = candidates[0];
          if (!candidate) break;
          const document = await documents.findOneAndUpdate({ ...filter, _id: candidate.documentId, ownerId: candidate._id },
            { $set: { 'indexTask.state': 'running', 'indexTask.leaseOwner': instanceId, 'indexTask.leaseUntil': new Date(Date.now() + config.taskLeaseMs).toISOString() } },
            { returnDocument: 'after' });
          if (!document?.indexTask) continue;
          served.set(document.ownerId, (served.get(document.ownerId) ?? 0) + 1);
          const guard: Filter<DocumentRecord> = { _id: document._id, ownerId: document.ownerId, indexingRunId: document.indexTask.runId,
            'indexTask.phase': phase, 'indexTask.state': 'running', 'indexTask.leaseOwner': instanceId, deleteRequested: { $ne: true } };
          if (closing) {
            await documents.updateOne(guard, { $set: { 'indexTask.state': 'queued' }, $unset: { 'indexTask.leaseOwner': '', 'indexTask.leaseUntil': '' } });
            break;
          }
          const controller = new AbortController();
          const done = execute(document, guard, controller).catch(() => { /* Mongo outage: the lease recovers the durable task. */ })
            .finally(() => { active.delete(document._id); wake(); });
          active.set(document._id, { phase, controller, done });
        }
      }
    } finally { pumping = false; finishPump(); }
  }

  function wake(): void { if (!closing) void pump().catch(() => {}); }
  function start(): void { timer = setInterval(wake, config.taskPollMs); timer.unref(); wake(); }
  async function cancel(documentId: string): Promise<void> {
    // A caller marks deleteRequested before cancelling. Wait out a claim whose
    // Mongo response has not yet returned, then cancel its now-visible handler.
    await pumpDone;
    const job = active.get(documentId);
    job?.controller.abort();
    await job?.done;
  }
  async function shutdown(): Promise<void> {
    closing = true;
    if (timer) clearInterval(timer);
    await pumpDone;
    for (const job of active.values()) job.controller.abort();
    await Promise.all([...active.values()].map(job => job.done));
  }
  return { enqueue, newTask, wake, start, cancel, shutdown };
}
