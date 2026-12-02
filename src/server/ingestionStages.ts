import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import type { DocumentRecord, IndexTask, KnowledgeBaseRecord } from './db.ts';
import type { KnowledgeDocument, Provider } from '../shared/types.ts';
import type { KnowledgeManifest, ParsedDocument } from '../core/manifest.ts';
import { createKnowledgeManifest, digestKnowledge } from '../core/manifest.ts';
import { parseStructuredKnowledge, AUTO_PDF_ROUTING_VERSION } from '../core/structured.ts';
import { embed } from './providers.ts';
import { config } from './config.ts';
import { AppError } from './security.ts';
import type { StageContext, StageResult } from './ingestionQueue.ts';

type Model = { knowledgeBase: KnowledgeBaseRecord; provider: Provider; key: string; dimensions?: number };
type Dependencies = {
  getModel: (ownerId: string, kbId: string) => Promise<Model>;
  directory: (ownerId: string, documentId: string, kind: 'originals' | 'artifacts') => string;
  artifactFile: (document: DocumentRecord, revision: string) => string;
  writeArtifact: (document: DocumentRecord, manifest: KnowledgeManifest) => Promise<string>;
  parsePdf: (buffer: Buffer, filename: string, signal: AbortSignal) => Promise<ParsedDocument>;
  setDimensions: (document: DocumentRecord, fingerprint: string, dimensions: number) => Promise<void>;
  publishChunks: (document: DocumentRecord, manifest: KnowledgeManifest, offset: number, vectors: number[][], signal: AbortSignal) => Promise<void>;
  publishDocument: (document: DocumentRecord, manifest: KnowledgeManifest, signal: AbortSignal) => Promise<void>;
  deleteRevision: (ownerId: string, documentId: string, revision: string) => Promise<void>;
  retireRevision?: (ownerId: string, documentId: string, revision: string) => Promise<void>;
};
const BATCH_SIZE = 64;
const maximumJSON = 48 * 1024 * 1024;
// Private control flow: a structure/OCR request becomes a durable task instead of
// holding a native-text parser slot while the separate service is busy.
const deferStructure = Symbol('defer-structure-parser');
const fail = (code: string, text: string, status = 503) => new AppError(code, text, status);
const providerSlots = new Map<string, number>();

async function readJSON<T>(file: string): Promise<T> {
  if ((await stat(file)).size > maximumJSON) throw fail('ARTIFACT_INVALID', '文件解析产物超出大小限制。');
  return JSON.parse(await readFile(file, 'utf8')) as T;
}
async function writeJSON(file: string, value: unknown): Promise<number> {
  const json = JSON.stringify(value);
  const size = Buffer.byteLength(json);
  if (size > maximumJSON) throw fail('ARTIFACT_INVALID', '文件解析产物超出大小限制。');
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try { await writeFile(temporary, json, { mode: 0o600, flag: 'wx' }); await rename(temporary, file); }
  finally { await rm(temporary, { force: true }); }
  return size;
}

export function createIngestionStages(deps: Dependencies) {
  const workDirectory = (document: DocumentRecord, task: IndexTask) => {
    if (!/^[a-f0-9-]{36}$/.test(task.runId)) throw fail('ARTIFACT_INVALID', '文件处理任务标识无效。');
    return path.join(deps.directory(document.ownerId, document._id, 'artifacts'), `work-${task.runId}`);
  };
  const stageStatus = (task: IndexTask, status: KnowledgeDocument['status']) => task.preserveReady ? 'ready' as const : status;
  async function pendingManifest(document: DocumentRecord, task: IndexTask): Promise<KnowledgeManifest> {
    if (!task.pendingRevision) throw fail('ARTIFACT_INVALID', '文件解析产物缺失，请重新建立索引。');
    const manifest = await readJSON<KnowledgeManifest>(deps.artifactFile(document, task.pendingRevision));
    if (manifest.tenantId !== document.ownerId || manifest.documentId !== document._id || manifest.knowledgeBaseId !== document.knowledgeBaseId ||
      manifest.retrievalRevision !== task.pendingRevision || !Array.isArray(manifest.chunks) || !manifest.chunks.length) throw fail('ARTIFACT_INVALID', '文件解析产物无效，请重新建立索引。');
    return manifest;
  }

  async function handle({ document, task, signal }: StageContext): Promise<StageResult> {
    signal.throwIfAborted();
    const model = await deps.getModel(document.ownerId, document.knowledgeBaseId);
    if (task.fingerprint && task.fingerprint !== model.knowledgeBase.fingerprint) throw fail('KNOWLEDGE_BASE_CONFLICT', '知识库模型已变化，请重新建立索引。', 409);
    if (task.phase === 'parse' || task.phase === 'structure') {
      const expected = path.join(deps.directory(document.ownerId, document._id, 'originals'), `source${path.extname(document.filename).toLowerCase()}`);
      if (document.filePath !== expected || (await stat(expected)).size > 15 * 1024 * 1024) throw fail('ORIGINAL_FILE_INVALID', '原文件无效或超过大小限制。');
      const buffer = await readFile(expected);
      const sourceHash = digestKnowledge(buffer);
      if (document.sourceHash && document.sourceHash !== sourceHash) throw fail('ORIGINAL_FILE_INVALID', '原文件校验失败，请重新上传。');
      const cachePath = path.join(deps.directory(document.ownerId, document._id, 'artifacts'), 'parsed.json');
      let parsed: ParsedDocument | undefined;
      try {
        const cached = await readJSON<{ version: string; sourceHash: string; filename: string; parsed: ParsedDocument }>(cachePath);
        if (cached.version === AUTO_PDF_ROUTING_VERSION && cached.sourceHash === sourceHash && cached.filename === document.filename && cached.parsed.blocks?.length && cached.parsed.fullText?.trim()) parsed = cached.parsed;
      } catch { /* Missing or obsolete cache: run the current automatic parser. */ }
      if (!parsed) {
        try {
          parsed = await parseStructuredKnowledge(buffer, document.filename, { signal,
            parseStructuredPdf: input => {
              if (task.phase === 'parse') throw deferStructure;
              return deps.parsePdf(input.buffer, input.filename, signal);
            } });
        } catch (error) {
          if (error !== deferStructure) throw error;
          signal.throwIfAborted();
          return { next: { phase: 'structure', fingerprint: model.knowledgeBase.fingerprint },
            document: { status: stageStatus(task, 'parsing'), sourceHash } };
        }
        signal.throwIfAborted();
        await writeJSON(cachePath, { version: AUTO_PDF_ROUTING_VERSION, sourceHash, filename: document.filename, parsed });
      }
      const manifest = await createKnowledgeManifest(parsed, { tenantId: document.ownerId, knowledgeBaseId: document.knowledgeBaseId,
        documentId: document._id, chunkSize: model.knowledgeBase.chunkSize, chunkOverlap: model.knowledgeBase.chunkOverlap,
        revisionSeed: `${model.knowledgeBase.fingerprint}:${task.runId}` });
      signal.throwIfAborted();
      const artifactPath = await deps.writeArtifact(document, manifest);
      return { next: { phase: 'embed', pendingRevision: manifest.retrievalRevision, fingerprint: model.knowledgeBase.fingerprint, embeddingOffset: 0,
        intermediateBytes: (await stat(artifactPath)).size }, document: { status: stageStatus(task, 'embedding'), sourceHash } };
    }

    const manifest = await pendingManifest(document, task);
    const directory = workDirectory(document, task);
    if (task.phase === 'embed') {
      const offset = task.embeddingOffset ?? 0;
      const chunks = manifest.chunks.slice(offset, offset + BATCH_SIZE);
      if (!chunks.length) throw fail('ARTIFACT_INVALID', '向量处理进度无效，请重新建立索引。');
      const file = path.join(directory, `${offset}.json`);
      let embedded: Awaited<ReturnType<typeof embed>> | undefined;
      try {
        const cached = await readJSON<{ revision: string; offset: number; dimensions: number; vectors: number[][] }>(file);
        const dimensions = task.dimensions ?? model.dimensions;
        if (cached.revision === manifest.retrievalRevision && cached.offset === offset && Number.isSafeInteger(cached.dimensions) && cached.dimensions > 0 && cached.dimensions <= 16000 &&
          (dimensions === undefined || cached.dimensions === dimensions) && Array.isArray(cached.vectors) && cached.vectors.length === chunks.length && cached.vectors.every(vector =>
            Array.isArray(vector) && vector.length === cached.dimensions && vector.every(value => typeof value === 'number' && Number.isFinite(value)) && vector.some(value => value !== 0))) embedded = cached;
      } catch { /* A missing/incomplete checkpoint is recomputed, never published. */ }
      if (!embedded) {
        // Imports have a per-account/provider allowance; interactive queries do not wait behind it.
        const slotKey = `${document.ownerId}:${model.provider.id}`;
        while ((providerSlots.get(slotKey) ?? 0) >= config.embeddingProviderConcurrency) await delay(25, undefined, { signal });
        providerSlots.set(slotKey, (providerSlots.get(slotKey) ?? 0) + 1);
        try { embedded = await embed(model.provider, model.key, model.knowledgeBase.embeddingModel.modelId, chunks.map(chunk => chunk.embeddingText), task.dimensions ?? model.dimensions, signal); }
        finally { const left = (providerSlots.get(slotKey) ?? 1) - 1; if (left) providerSlots.set(slotKey, left); else providerSlots.delete(slotKey); }
      }
      signal.throwIfAborted();
      if (embedded.dimensions > 16000) throw fail('EMBEDDING_DIMENSION_UNSUPPORTED', '当前向量数据库最多支持 16000 维，请选择较小维度。', 400);
      await deps.setDimensions(document, model.knowledgeBase.fingerprint, embedded.dimensions);
      const bytes = await writeJSON(file, { revision: manifest.retrievalRevision, offset, dimensions: embedded.dimensions, vectors: embedded.vectors });
      const nextOffset = offset + chunks.length;
      return { next: { phase: nextOffset >= manifest.chunks.length ? 'publish' : 'embed', embeddingOffset: nextOffset, dimensions: embedded.dimensions,
        intermediateBytes: (task.intermediateBytes ?? 0) + bytes }, document: { status: stageStatus(task, nextOffset >= manifest.chunks.length ? 'indexing' : 'embedding') } };
    }

    const offset = task.publishOffset ?? 0;
    const batch = await readJSON<{ revision: string; offset: number; dimensions: number; vectors: number[][] }>(path.join(directory, `${offset}.json`));
    const count = Math.min(BATCH_SIZE, manifest.chunks.length - offset);
    if (batch.revision !== manifest.retrievalRevision || batch.offset !== offset || batch.dimensions !== task.dimensions || !Array.isArray(batch.vectors) || batch.vectors.length !== count || batch.vectors.some(vector =>
      !Array.isArray(vector) || vector.length !== task.dimensions || !vector.every(value => typeof value === 'number' && Number.isFinite(value)))) throw fail('ARTIFACT_INVALID', '向量处理产物无效，请重新建立索引。');
    await deps.publishChunks(document, manifest, offset, batch.vectors, signal);
    signal.throwIfAborted();
    if (offset + count < manifest.chunks.length) return { next: { publishOffset: offset + count } };
    await deps.publishDocument(document, manifest, signal);
    signal.throwIfAborted();
    const current = await deps.getModel(document.ownerId, document.knowledgeBaseId);
    if (current.knowledgeBase.fingerprint !== task.fingerprint) throw fail('KNOWLEDGE_BASE_CONFLICT', '知识库模型已变化，请重新建立索引。', 409);
    return { done: true, document: { status: 'ready', revision: manifest.retrievalRevision, artifactPath: deps.artifactFile(document, manifest.retrievalRevision),
      chunkCount: manifest.chunks.length, parser: manifest.parserName, limitations: manifest.limitations }, afterCommit: async () => {
      await rm(directory, { recursive: true, force: true });
      if (document.revision && document.revision !== manifest.retrievalRevision) await (deps.retireRevision ?? deps.deleteRevision)(document.ownerId, document._id, document.revision).catch(() => {});
    } };
  }
  async function failed(document: DocumentRecord, task: IndexTask): Promise<void> {
    await rm(workDirectory(document, task), { recursive: true, force: true });
    if (task.pendingRevision && task.pendingRevision !== document.revision) await deps.deleteRevision(document.ownerId, document._id, task.pendingRevision);
  }
  return { handle, failed };
}
