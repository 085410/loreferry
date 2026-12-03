import path from 'node:path';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import type { Filter } from 'mongodb';
import type { DocumentRecord, Collections, IndexTask, KnowledgeBaseRecord, ProviderRecord } from './db.ts';
import type { CategoryRoutingResult, Evidence, KnowledgeDocument, ModelSelection, Provider, SearchRequest, SearchResponse, SearchScope } from '../shared/types.ts';
import { categoryRoutingMessages, categoryRoutingTagsSchema, InvalidRoutingSelection, parseCategoryRoutingPlan, partitionRoutingDocumentGroups } from '../core/categoryRouting.ts';
import { checkEvidenceSupport, type EvidenceJudge } from './evidenceSupport.ts';
import { interleaveKnowledgeRanks } from '../core/language.ts';
import { normalizeKnowledgeLexicalQuery, normalizeKnowledgeRetrievalEntities } from '../core/query.ts';
import type { RoutingCandidate, RoutingUnclassifiedDirectory } from '../core/categoryRouting.ts';
import type { KnowledgeManifest, ParsedDocument } from '../core/manifest.ts';
import { digestKnowledge, serializeKnowledgeTable } from '../core/manifest.ts';
import { fuseKnowledgeRanks, selectKnowledgeEvidence } from '../core/evidence.ts';
import { AppError, decrypt } from './security.ts';
import { ProviderError, embed, streamChat } from './providers.ts';
import { config } from './config.ts';
import { createIngestionQueue } from './ingestionQueue.ts';
import { createIngestionStages } from './ingestionStages.ts';
import { createParserClient, limitedJSON, PDF_REQUEST_TIMEOUT_MS } from './parserClient.ts';
import { uploadContentHash, uploadDocumentId } from './uploads.ts';
import { buildEvidencePreview, evidencePreviewPageWindow, MAX_PDF_PREVIEW_BYTES, PDF_PREVIEW_RENDERER_VERSION, validateEvidencePdfPreview } from '../core/preview.ts';
import type { EvidencePdfPreview, EvidencePreview } from '../shared/preview.ts';

type Upload = { originalname: string; mimetype: string; buffer?: Buffer; path?: string; size: number; uploadId?: string };
type LexicalHit = { id: string; documentId: string; revision: string; _rankingScore?: number };
type LexicalResponse = { hits: LexicalHit[] };
type VectorHit = { id: string; documentId: string; revision: string; text: string; distance: number };
type MeiliTask = { taskUid: number; status?: string; error?: { code?: string } };
type ModelContext = { knowledgeBase: KnowledgeBaseRecord; provider: Provider; key: string; dimensions?: number };
type EvidenceIdentity = { documentId: string; revision: string; chunkId: string; mode: Evidence['mode'] };

const recoverableProviderCodes = new Set(['PROVIDER_UNAVAILABLE', 'PROVIDER_TIMEOUT', 'PROVIDER_DNS_FAILED', 'PROVIDER_RATE_LIMITED']);
const activeStages: KnowledgeDocument['status'][] = ['pending', 'parsing', 'embedding', 'indexing'];
const fileTypes = new Set(['.pdf', '.docx', '.md', '.markdown', '.txt']);
const message = (code: string, text: string, status = 400): AppError => new AppError(code, text, status);
const invalidRoutingOutput = () => message('CATEGORY_ROUTING_INVALID', '分类路由模型未返回有效结果。请选择可输出 JSON 的聊天模型后重试。', 502);
const now = () => new Date().toISOString();
const component = (value: string): string => {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw message('STORAGE_ID_INVALID', '文件存储标识无效。');
  return value;
};

export function publicProvider(provider: ProviderRecord): Provider {
  const { _id, ownerId: _owner, keyEncrypted, ...result } = provider;
  return { id: _id, ...result, hasKey: Boolean(keyEncrypted) };
}

export function publicDocument(document: DocumentRecord): KnowledgeDocument {
  const { _id, ownerId: _owner, filePath: _file, artifactPath: _artifact, indexingRunId: _run, indexTask: _task, sourceHash: _hash, uploadId: _upload, deleteRequested: _delete, lastIngestionError: _diagnostic, ...result } = document;
  return { id: _id, ...result, ...(_task && { processing: true }) };
}

/** Credentials are deliberately excluded: rotating a key does not change the vector space. */
export function computeKnowledgeFingerprint(provider: Provider, modelId: string): string {
  const url = new URL(provider.baseUrl);
  url.pathname = url.pathname.replace(/\/+$/, '');
  const model = provider.models.find((entry) => entry.kind === 'embedding' && entry.id === modelId);
  return digestKnowledge(JSON.stringify({ version: 1, providerId: provider.id, kind: provider.kind,
    endpoint: url.toString().replace(/\/$/, ''), modelId, dimensions: model?.dimensions ?? 'auto' }));
}

/** UTF-8 byte count is a conservative upper bound for byte-fallback text tokenizers. */
export const conservativeTokenCount = (text: string): number => Buffer.byteLength(text, 'utf8');

export function intersectDocumentScopes(requested: DocumentRecord[], restricted?: DocumentRecord[]): DocumentRecord[] {
  if (restricted === undefined) return requested;
  const allowed = new Set(restricted.map((document) => document._id));
  return requested.filter((document) => allowed.has(document._id));
}

function privateDirectory(ownerId: string, documentId: string, kind: 'originals' | 'artifacts'): string {
  return path.join(config.dataDirectory, kind, component(ownerId), component(documentId));
}
function artifactFile(document: Pick<DocumentRecord, 'ownerId' | '_id'>, revision: string): string {
  if (!/^[a-f0-9]{64}$/.test(revision)) throw message('ARTIFACT_REVISION_INVALID', '文档版本无效。');
  return path.join(privateDirectory(document.ownerId, document._id, 'artifacts'), `${revision}.json`);
}

function evidenceId(ownerId: string, identity: EvidenceIdentity): string {
  const payload = Buffer.from(JSON.stringify(identity)).toString('base64url');
  const signature = createHmac('sha256', Buffer.from(config.encryptionKey, 'hex')).update(`${ownerId}:${payload}`).digest('base64url');
  return `v1.${payload}.${signature}`;
}
function parseEvidenceId(ownerId: string, id: string): EvidenceIdentity {
  try {
    if (id.length > 2000) throw new Error();
    const [version, payload, signature, extra] = id.split('.');
    if (version !== 'v1' || !payload || !signature || extra) throw new Error();
    const expected = createHmac('sha256', Buffer.from(config.encryptionKey, 'hex')).update(`${ownerId}:${payload}`).digest();
    const actual = Buffer.from(signature, 'base64url');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error();
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as EvidenceIdentity;
    if (!decoded || typeof decoded.documentId !== 'string' || typeof decoded.revision !== 'string' || typeof decoded.chunkId !== 'string' ||
        !['CHUNK', 'SECTION', 'TABLE', 'FULL_DOCUMENT'].includes(decoded.mode)) throw new Error();
    return decoded;
  } catch { throw message('EVIDENCE_NOT_FOUND', '证据不存在、已失效或不属于当前账号。', 404); }
}

async function readRoutingPlan(judge: EvidenceJudge, messages: ReturnType<typeof categoryRoutingMessages>, query: string,
  candidates: RoutingCandidate[], directories: RoutingUnclassifiedDirectory[], signal: AbortSignal) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    let output = '';
    let oversized = false;
    const prompt = attempt === 0 ? messages : [
      { role: 'system' as const, content: `${messages[0].content}\nReturn exactly one JSON object in the specified format.` },
      ...messages.slice(1),
    ];
    try {
      await streamChat(judge.provider, judge.key, judge.modelId, prompt, delta => {
        output += delta;
        if (Buffer.byteLength(output, 'utf8') > 8192) {
          oversized = true;
          throw invalidRoutingOutput();
        }
      }, signal, { purpose: 'category-routing' });
    } catch (error) {
      if (oversized && !signal.aborted) throw invalidRoutingOutput();
      throw error;
    }
    signal.throwIfAborted();
    try { return parseCategoryRoutingPlan(output, candidates, query, directories); }
    catch (error) {
      if (error instanceof InvalidRoutingSelection) throw error;
      if (attempt === 1) throw invalidRoutingOutput();
    }
  }
}

export function createKnowledgeEngine(db: Collections) {
  const parserClient = createParserClient(config.parserUrl, config.internalToken);
  const parserRequest = parserClient.request;
  const documentsIndex = `${config.lexicalPrefix}_documents`;
  const chunksIndex = `${config.lexicalPrefix}_chunks`;
  const removingKnowledgeBases = new Set<string>();
  const uploadingKnowledgeBases = new Set<string>();
  const mutationTails = new Map<string, Promise<void>>();
  const cleanupTimers = new Set<ReturnType<typeof setTimeout>>();
  const rebuildBlocks = new Map<string, string>();
  const previewJobs = new Map<string, { controller: AbortController; consumers: number; promise: Promise<EvidencePdfPreview> }>();
  const previewCache = new Map<string, { value: EvidencePdfPreview; bytes: number; expires: number }>();
  type PreviewMetadata = { preview: EvidencePreview; window: ReturnType<typeof evidencePreviewPageWindow> };
  const previewMetadataCache = new Map<string, { value: PreviewMetadata; fingerprint: string; bytes: number; expires: number }>();
  const previewMetadataLoads = new Map<string, Promise<PreviewMetadata>>();
  // Image-only rendering must never queue behind slow OCR localization.
  const previewLanes = {
    image: { active: 0, limit: 2, queue: [] as Array<{ start: () => void; cancel: () => void }> },
    locate: { active: 0, limit: 1, queue: [] as Array<{ start: () => void; cancel: () => void }> },
  };
  let maintenanceTimer: ReturnType<typeof setInterval> | undefined;
  let maintenanceRunning = false;
  let maintenanceDone: Promise<void> = Promise.resolve();
  let schedulerStarted = false;
  let closing = false;

  async function meili<T>(route: string, body?: object, method = body ? 'POST' : 'GET', signal?: AbortSignal): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`${config.meiliUrl}${route}`, { method, signal: AbortSignal.any([AbortSignal.timeout(30000), ...(signal ? [signal] : [])]),
        headers: { authorization: `Bearer ${config.meiliKey}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error' });
    } catch {
      if (signal?.aborted) throw message('OPERATION_CANCELLED', '操作已取消。', 499);
      throw message('LEXICAL_UNAVAILABLE', '关键词检索服务暂时不可用。', 503);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw message(response.status === 404 ? 'LEXICAL_INDEX_NOT_FOUND' : response.status === 401 || response.status === 403 ? 'LEXICAL_AUTH_FAILED' : 'LEXICAL_UNAVAILABLE', '关键词检索服务未能完成处理。', response.status);
    }
    return limitedJSON<T>(response);
  }

  async function waitTask(task: MeiliTask, signal?: AbortSignal): Promise<void> {
    const end = Date.now() + 120000;
    while (Date.now() < end) {
      signal?.throwIfAborted();
      const current = await meili<MeiliTask>(`/tasks/${task.taskUid}`, undefined, 'GET', signal);
      if (current.status === 'succeeded') return;
      if (current.status === 'failed' || current.status === 'canceled') throw message('LEXICAL_INDEX_FAILED', '关键词索引写入失败，请重试。', 503);
      await new Promise<void>((resolve) => { const timer = setTimeout(resolve, 100); timer.unref(); });
    }
    throw message('LEXICAL_INDEX_TIMEOUT', '关键词索引处理超时，请重试。', 504);
  }

  async function initializeIndex(index: string, searchableAttributes: string[]): Promise<void> {
    try { await meili(`/indexes/${index}`); }
    catch (error) {
      if (!(error instanceof AppError) || error.code !== 'LEXICAL_INDEX_NOT_FOUND') throw error;
      await waitTask(await meili<MeiliTask>('/indexes', { uid: index, primaryKey: 'id' }));
    }
    await waitTask(await meili<MeiliTask>(`/indexes/${index}/settings`, {
      searchableAttributes, filterableAttributes: ['ownerId', 'knowledgeBaseId', 'documentId', 'revision'],
      displayedAttributes: ['id', 'documentId', 'revision'], pagination: { maxTotalHits: 10000 },
    }, 'PATCH'));
  }

  async function getModel(ownerId: string, kbId: string): Promise<ModelContext> {
    const knowledgeBase = await db.knowledgeBases.findOne({ _id: kbId, ownerId });
    if (!knowledgeBase) throw message('KNOWLEDGE_BASE_NOT_FOUND', '知识库不存在。', 404);
    if (knowledgeBase.rebuildIntent) throw message('KNOWLEDGE_BASE_REBUILD_PENDING', '知识库正在恢复模型重建，请稍后重试。', 503);
    const record = await db.providers.findOne({ _id: knowledgeBase.embeddingModel.providerId, ownerId });
    if (!record) throw message('EMBEDDING_PROVIDER_MISSING', '知识库绑定的模型服务商已不存在，请重新配置。');
    const provider = publicProvider(record);
    const model = provider.models.find((entry) => entry.id === knowledgeBase.embeddingModel.modelId && entry.kind === 'embedding');
    if (!model) throw message('EMBEDDING_MODEL_MISSING', '知识库绑定的向量模型已不存在，请重新配置。');
    if (computeKnowledgeFingerprint(provider, model.id) !== knowledgeBase.fingerprint) throw message('EMBEDDING_SPACE_CHANGED', '向量服务地址、型号或维度已变化；请恢复原配置，或在知识库设置重新绑定模型并重建索引。', 409);
    let key: string;
    try { key = decrypt(record.keyEncrypted); } catch { throw message('PROVIDER_CREDENTIAL_INVALID', '模型凭据无法解密，请重新保存密钥。'); }
    return { knowledgeBase, provider, key, dimensions: knowledgeBase.dimensions ?? model.dimensions };
  }

  async function readManifest(document: DocumentRecord): Promise<KnowledgeManifest> {
    if (!document.revision) throw message('DOCUMENT_NOT_READY', '文档尚未完成索引。', 409);
    const file = artifactFile(document, document.revision);
    if (document.artifactPath !== file) throw message('ARTIFACT_INVALID', '文档解析产物无效，请重建索引。', 503);
    try {
      if ((await stat(file)).size > 48 * 1024 * 1024) throw new Error();
      const manifest = JSON.parse(await readFile(file, 'utf8')) as KnowledgeManifest;
      if (manifest.tenantId !== document.ownerId || manifest.documentId !== document._id || manifest.knowledgeBaseId !== document.knowledgeBaseId ||
          manifest.retrievalRevision !== document.revision || !Array.isArray(manifest.chunks) || !Array.isArray(manifest.blocks)) throw new Error();
      return manifest;
    } catch { throw message('ARTIFACT_INVALID', '文档解析产物不可读取，请重建索引。', 503); }
  }

  async function parsedDocument(ownerId: string, id: string) {
    const filter = { _id: id, ownerId, deleteRequested: { $ne: true } };
    const document = await db.documents.findOne(filter);
    if (!document) throw message('DOCUMENT_NOT_FOUND', '文件不存在。', 404);
    const manifest = await readManifest(document);
    const current = await db.documents.countDocuments({ ...filter, revision: document.revision }, { limit: 1 });
    if (!current) throw message('DOCUMENT_NOT_FOUND', '文件已更新，请重试。', 404);
    return { filename: document.filename, revision: document.revision, parser: manifest.parserName,
      ocrUsed: manifest.parserCapabilities?.ocrUsed, pages: manifest.pageCount,
      text: (manifest.fullText ?? manifest.text).slice(0, 24000), truncated: (manifest.fullText ?? manifest.text).length > 24000 };
  }

  async function deleteRevision(ownerId: string, documentId: string, revision?: string): Promise<void> {
    await parserRequest('/vectors/delete', { ownerId, documentId, ...(revision ? { revision } : {}) });
    const filter = [`ownerId = ${JSON.stringify(ownerId)}`, `documentId = ${JSON.stringify(documentId)}`, ...(revision ? [`revision = ${JSON.stringify(revision)}`] : [])];
    for (const index of [chunksIndex, documentsIndex]) await waitTask(await meili<MeiliTask>(`/indexes/${index}/documents/delete`, { filter }));
    if (revision) await rm(artifactFile({ ownerId, _id: documentId }, revision), { force: true });
  }

  async function writeArtifact(document: DocumentRecord, manifest: KnowledgeManifest): Promise<string> {
    const directory = privateDirectory(document.ownerId, document._id, 'artifacts');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const file = artifactFile(document, manifest.retrievalRevision);
    const temporary = `${file}.${randomUUID()}.tmp`;
    try { await writeFile(temporary, JSON.stringify(manifest), { mode: 0o600, flag: 'wx' }); await rename(temporary, file); }
    finally { await rm(temporary, { force: true }); }
    return file;
  }

  const stages = createIngestionStages({
    getModel, directory: privateDirectory, artifactFile, writeArtifact, deleteRevision,
    retireRevision: async (ownerId, documentId, revision) => {
      // Give in-flight searches time to finish reading their already scoped artifact.
      const timer = setTimeout(() => { cleanupTimers.delete(timer); void deleteRevision(ownerId, documentId, revision).catch(() => {}); }, 300000);
      timer.unref(); cleanupTimers.add(timer);
    },
    parsePdf: (buffer, filename, signal) => {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(buffer)], { type: 'application/pdf' }), filename);
      return parserRequest<ParsedDocument>('/parse/pdf', form, signal, PDF_REQUEST_TIMEOUT_MS);
    },
    setDimensions: async (document, fingerprint, dimensions) => {
      const result = await db.knowledgeBases.updateOne({ _id: document.knowledgeBaseId, ownerId: document.ownerId, fingerprint,
        $or: [{ dimensions: { $exists: false } }, { dimensions }] }, { $set: { dimensions, updatedAt: now() } });
      if (!result.matchedCount) throw message('EMBEDDING_DIMENSION_MISMATCH', '知识库向量维度不一致，请重新配置。', 409);
    },
    publishChunks: async (document, manifest, offset, vectors, signal) => {
      const chunks = manifest.chunks.slice(offset, offset + vectors.length);
      await parserRequest('/vectors/upsert', { ownerId: document.ownerId, documentId: document._id, revision: manifest.retrievalRevision,
        fingerprint: document.indexTask!.fingerprint, chunks: chunks.map((chunk, index) => ({ id: chunk.id, text: chunk.rawText, vector: vectors[index] })) }, signal);
      await waitTask(await meili<MeiliTask>(`/indexes/${chunksIndex}/documents`, chunks.map(chunk => ({ id: chunk.id,
        ownerId: document.ownerId, knowledgeBaseId: document.knowledgeBaseId, documentId: document._id, revision: manifest.retrievalRevision,
        title: manifest.title, sectionPath: chunk.sectionPath.join(' / '), tableCaption: chunk.tableCaption ?? '', text: chunk.rawText })), 'POST', signal), signal);
    },
    publishDocument: async (document, manifest, signal) => {
      await waitTask(await meili<MeiliTask>(`/indexes/${documentsIndex}/documents`, [{ id: digestKnowledge(`${document.ownerId}:${document._id}:${manifest.retrievalRevision}`),
        ownerId: document.ownerId, knowledgeBaseId: document.knowledgeBaseId, documentId: document._id, revision: manifest.retrievalRevision,
        title: manifest.title, headings: manifest.sections?.map(section => section.headingPath.join(' / ')).join('\n') ?? '' }], 'POST', signal), signal);
    },
  });
  const scheduler = createIngestionQueue(db.documents, stages.handle, removingKnowledgeBases, stages.failed);
  const enqueue = scheduler.enqueue;

  async function scopeDocumentFilter(ownerId: string, scope: SearchScope): Promise<Filter<DocumentRecord> | null> {
    if (!scope.knowledgeBaseIds?.length || scope.documentIds?.length === 0 || scope.categoryIds?.length === 0) return null;
    const bases = await db.knowledgeBases.find({ ownerId, _id: { $in: scope.knowledgeBaseIds } }, { projection: { _id: 1, rebuildIntent: 1 } }).toArray();
    if (!bases.length) return null;
    if (bases.some(base => base.rebuildIntent)) throw message('KNOWLEDGE_BASE_REBUILD_PENDING', '知识库正在恢复模型重建，请稍后重试。', 503);
    const baseIds = bases.map((base) => base._id);
    let categoryBranches: Filter<DocumentRecord>[] | undefined;
    if (scope.categoryIds !== undefined) {
      const categories = await db.categories.find({ ownerId, knowledgeBaseId: { $in: baseIds } }).toArray();
      categoryBranches = [];
      for (const knowledgeBaseId of baseIds) {
        // Keep each category paired with its actual KB, including descendants.
        // Otherwise a corrupt cross-KB reference could enter an authorized
        // category scope and subsequently be treated as a default directory.
        const baseCategories = categories.filter(category => category.knowledgeBaseId === knowledgeBaseId);
        const selected = new Set(baseCategories.filter(category => scope.categoryIds!.includes(category._id)).map(category => category._id));
        if (scope.includeDescendants !== false) {
          let changed = true;
          while (changed) { changed = false; for (const category of baseCategories) if (category.parentId && selected.has(category.parentId) && !selected.has(category._id)) { selected.add(category._id); changed = true; } }
        }
        if (selected.size) categoryBranches.push({ knowledgeBaseId, categoryId: { $in: [...selected] } });
      }
      if (!categoryBranches.length) return null;
    }
    return { ownerId, knowledgeBaseId: { $in: baseIds }, status: 'ready', revision: { $ne: null }, deleteRequested: { $ne: true },
      ...(categoryBranches ? { $or: categoryBranches } : {}), ...(scope.documentIds ? { _id: { $in: scope.documentIds } } : {}) };
  }

  async function readScopedDocuments(filter: Filter<DocumentRecord> | null): Promise<DocumentRecord[]> {
    if (!filter) return [];
    const documents = await db.documents.find(filter).limit(10001).toArray();
    if (documents.length > 10000) throw message('SEARCH_SCOPE_TOO_LARGE', '当前检索范围超过 10000 份文件，请缩小知识库范围。');
    return documents;
  }

  async function scopeDocuments(ownerId: string, scope: SearchScope): Promise<DocumentRecord[]> {
    return readScopedDocuments(await scopeDocumentFilter(ownerId, scope));
  }

  async function resolvedDocumentFilter(ownerId: string, scope: SearchScope, restriction?: SearchScope): Promise<Filter<DocumentRecord> | null> {
    const requested = await scopeDocumentFilter(ownerId, scope);
    if (!requested || !restriction) return requested;
    const allowed = await scopeDocumentFilter(ownerId, restriction);
    return allowed ? { $and: [requested, allowed] } : null;
  }

  async function resolvedScope(ownerId: string, scope: SearchScope, restriction?: SearchScope): Promise<DocumentRecord[]> {
    return readScopedDocuments(await resolvedDocumentFilter(ownerId, scope, restriction));
  }

  async function routeCategories(ownerId: string, query: string, filter: Filter<DocumentRecord>, signal?: AbortSignal) {
    // Group metadata before loading file IDs: a large allowed corpus can be
    // narrowed by category without materializing an unbounded document list.
    const groups = await db.documents.aggregate<{ _id: { categoryId: string | null; knowledgeBaseId: string }; documentCount: number }>([
      { $match: filter }, { $group: { _id: { categoryId: '$categoryId', knowledgeBaseId: '$knowledgeBaseId' }, documentCount: { $sum: 1 } } },
    ]).toArray();
    const routing: CategoryRoutingResult = { mode: 'auto', candidateCategories: 0, selectedCategories: [], skippedUnclassifiedDocuments: 0 };
    const warnings: string[] = [];
    let judge: EvidenceJudge | undefined;
    let routingModelMs = 0;
    if (!groups.length) return { judge, routingModelMs, filter: null, routing, warnings, lexicalQueries: [query] };
    const baseIds = [...new Set(groups.map(group => group._id.knowledgeBaseId))];
    const [categories, bases] = await Promise.all([
      db.categories.find({ ownerId, knowledgeBaseId: { $in: baseIds } }).toArray(),
      db.knowledgeBases.find({ ownerId, _id: { $in: baseIds } }).toArray(),
    ]);
    const categoryMap = new Map(categories.map(category => [category._id, category]));
    const { classified, unclassified } = partitionRoutingDocumentGroups(groups.map(group => ({ ...group._id, documentCount: group.documentCount })),
      categories.map(category => ({ id: category._id, knowledgeBaseId: category.knowledgeBaseId })));
    const unclassifiedCounts = new Map<string, number>();
    for (const group of unclassified) unclassifiedCounts.set(group.knowledgeBaseId, (unclassifiedCounts.get(group.knowledgeBaseId) ?? 0) + group.documentCount);
    const unclassifiedDirectories: RoutingUnclassifiedDirectory[] = [...unclassifiedCounts].map(([knowledgeBaseId, documentCount]) => {
      const base = bases.find(candidate => candidate._id === knowledgeBaseId);
      return { knowledgeBaseId, documentCount, name: '未分类', automatic: true,
        knowledgeBaseName: base?.name ?? '', knowledgeBaseDescription: base?.description ?? '' };
    });
    if (unclassifiedDirectories.length) {
      routing.includedUnclassifiedDocuments = [...unclassifiedCounts.values()].reduce((sum, count) => sum + count, 0);
      routing.unclassifiedKnowledgeBases = unclassifiedDirectories.map(({ knowledgeBaseId, documentCount }) => ({ knowledgeBaseId, documentCount }));
    }
    // Every branch remains intersected with the caller's already authorized
    // owner/KB/category/document/revision filter. A category-scoped token cannot
    // gain that KB's unrelated unclassified files through this OR expression.
    const routedFilter = (selected: string[]): Filter<DocumentRecord> | null => {
      const branches: Filter<DocumentRecord>[] = selected.length ? [{ categoryId: { $in: selected } }] : [];
      for (const directory of unclassifiedDirectories) branches.push({ knowledgeBaseId: directory.knowledgeBaseId,
        categoryId: { $nin: categories.filter(category => category.knowledgeBaseId === directory.knowledgeBaseId).map(category => category._id) } });
      return branches.length ? { $and: [filter, { $or: branches }] } : null;
    };
    const routerUnavailable = (error: unknown) => {
      if (signal?.aborted) throw message('OPERATION_CANCELLED', '检索已取消。', 499);
      const narrowFallback = error instanceof ProviderError || error instanceof AppError && [
        'ROUTING_MODEL_REQUIRED', 'CATEGORY_ROUTING_CONTEXT_TOO_LARGE', 'CATEGORY_ROUTING_TIMEOUT', 'CATEGORY_ROUTING_TAGS_REQUIRED',
      ].includes(error.code);
      const malformedOutput = error instanceof AppError && error.code === 'CATEGORY_ROUTING_INVALID' && Boolean(judge);
      if (!unclassifiedDirectories.length || (!narrowFallback && !malformedOutput)) throw error;
      routing.fallbackToUnclassified = true;
      warnings.push(error instanceof AppError && error.code === 'CATEGORY_ROUTING_TAGS_REQUIRED'
        ? '部分分类说明尚未完善，本次仅检索授权范围内的未分类文件。'
        : '分类路由服务暂时不可用，本次仅检索授权范围内的未分类文件。');
      return { judge, routingModelMs, filter: routedFilter([]), routing, warnings, lexicalQueries: [query] };
    };
    const candidates: RoutingCandidate[] = [];
    routing.candidateCategories = classified.length;
    let plan: Awaited<ReturnType<typeof readRoutingPlan>>;
    try {
      for (const group of classified) {
        const category = categoryMap.get(group.categoryId!);
        const tags = categoryRoutingTagsSchema.safeParse(category?.routingTags);
        if (!category || !tags.success) throw message('CATEGORY_ROUTING_TAGS_REQUIRED', `分类「${category?.name || '未知分类'}」尚未完善分类说明。请填写适用场景和至少 3 个不同的示例问题。`);
        const path = [category.name];
        const seen = new Set([category._id]);
        let parentId = category.parentId;
        while (parentId && !seen.has(parentId) && path.length < 20) {
          seen.add(parentId);
          const parent = categoryMap.get(parentId);
          if (!parent || parent.knowledgeBaseId !== category.knowledgeBaseId) break;
          path.unshift(parent.name);
          parentId = parent.parentId;
        }
        candidates.push({ id: category._id, name: category.name, knowledgeBaseId: category.knowledgeBaseId, path,
          knowledgeBaseName: bases.find(base => base._id === category.knowledgeBaseId)?.name ?? '', routingTags: tags.data, documentCount: group.documentCount });
      }
      const account = await db.users.findOne({ _id: ownerId });
      const selection = account?.settings.chatModel;
      if (!selection) throw message('ROUTING_MODEL_REQUIRED', '智能分类路由需要聊天模型。请在模型服务中配置默认聊天模型。');
      const record = await db.providers.findOne({ _id: selection.providerId, ownerId });
      const model = record?.models.find(entry => entry.kind === 'chat' && entry.id === selection.modelId);
      if (!record || !model) throw message('ROUTING_MODEL_REQUIRED', '智能分类路由的聊天模型不可用，请检查默认聊天模型配置。');
      const messages = categoryRoutingMessages(query, candidates, unclassifiedDirectories);
      if (conservativeTokenCount(JSON.stringify(messages)) > Math.min(model.contextWindow ?? 32768, 131072) - 2048)
        throw message('CATEGORY_ROUTING_CONTEXT_TOO_LARGE', '分类标签总长度超过路由模型的上下文预算，请缩小知识库范围、精简标签或配置更大上下文的聊天模型。');
      let key: string;
      try { key = decrypt(record.keyEncrypted); }
      catch { throw message('ROUTING_MODEL_REQUIRED', '分类路由模型的凭据不可用，请检查默认聊天模型配置。'); }
      judge = { provider: publicProvider(record), key, modelId: model.id, contextWindow: model.contextWindow ?? 32768 };
      const modelStarted = performance.now();
      const deadline = AbortSignal.timeout(45000);
      const operation = AbortSignal.any([deadline, ...(signal ? [signal] : [])]);
      try {
        plan = await readRoutingPlan(judge, messages, query, candidates, unclassifiedDirectories, operation);
      } catch (error) {
        if (signal?.aborted) throw message('OPERATION_CANCELLED', '检索已取消。', 499);
        if (deadline.aborted) throw message('CATEGORY_ROUTING_TIMEOUT', '分类路由超时，请稍后重试。', 504);
        throw error;
      } finally { routingModelMs = Math.round(performance.now() - modelStarted); }
    } catch (error) {
      if (error instanceof InvalidRoutingSelection) throw invalidRoutingOutput();
      return routerUnavailable(error);
    }
    const selected = plan.categoryIds;
    routing.selectedCategories = selected.map(id => {
      const category = categoryMap.get(id)!;
      return { id, name: category.name, knowledgeBaseId: category.knowledgeBaseId };
    });
    if (!selected.length && !unclassifiedDirectories.length) warnings.push('智能路由未找到与问题相关的分类，请调整问题、完善分类的适用场景和示例问题。');
    return { judge, routingModelMs, filter: routedFilter(selected), routing, warnings, lexicalQueries: plan.lexicalQueries };
  }

  async function unclassifiedCount(ownerId: string, kbId: string): Promise<number> {
    const categories = await db.categories.find({ ownerId, knowledgeBaseId: kbId }, { projection: { _id: 1 } }).toArray();
    return db.documents.countDocuments({ ownerId, knowledgeBaseId: kbId, deleteRequested: { $ne: true }, categoryId: { $nin: categories.map(category => category._id) } });
  }

  // Short metadata operations wait their turn instead of rejecting parallel uploads.
  // This application intentionally runs one API process; task claims themselves are leased.
  async function withCategoryMutation<T>(ownerId: string, kbId: string, work: () => Promise<T>, allowRebuildIntent = false): Promise<T> {
    const key = `${ownerId}:${kbId}`;
    const previous = mutationTails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const tail = new Promise<void>(resolve => { release = resolve; });
    mutationTails.set(key, tail);
    await previous;
    uploadingKnowledgeBases.add(kbId);
    try {
      if (closing) throw message('SERVICE_STOPPING', '服务正在停止。', 503);
      const base = await db.knowledgeBases.findOne({ _id: kbId, ownerId });
      if (!base) throw message('KNOWLEDGE_BASE_NOT_FOUND', '知识库不存在。', 404);
      if (base.rebuildIntent && !allowRebuildIntent) throw message('KNOWLEDGE_BASE_REBUILD_PENDING', '知识库正在恢复模型重建，请稍后再修改或上传文件。', 409);
      return await work();
    } finally { uploadingKnowledgeBases.delete(kbId); release(); if (mutationTails.get(key) === tail) mutationTails.delete(key); }
  }

  async function search(ownerId: string, request: SearchRequest, restriction?: SearchScope, signal?: AbortSignal): Promise<SearchResponse> {
    const started = Date.now();
    let judge: EvidenceJudge | undefined;
    const timings = { routingModelMs: 0, embeddingMs: 0, vectorStoreMs: 0, fusionMs: 0, verificationMs: 0, routingMs: 0, lexicalMs: 0, semanticMs: 0, evidenceMs: 0 };
    if (request.routingMode !== undefined && request.routingMode !== 'auto') throw message('ROUTING_MODE_INVALID', '检索统一使用智能分类路由。');
    const allowedBaseIds = request.knowledgeBaseIds.filter(id => !restriction || restriction.knowledgeBaseIds.includes(id));
    const ownedBases = await db.knowledgeBases.find({ ownerId, _id: { $in: allowedBaseIds } }, { projection: { _id: 1, rebuildIntent: 1 } }).toArray();
    for (const base of ownedBases) {
      if (base.rebuildIntent) throw message('KNOWLEDGE_BASE_REBUILD_PENDING', '知识库正在恢复模型重建，请稍后重试。', 503);
    }
    const query = request.query.trim();
    if (!query || query.length > 4000) throw message('QUERY_INVALID', '请输入不超过 4000 字符的问题。');
    const topK = Math.max(1, Math.min(20, request.topK ?? 6));
    const maxTokens = Math.max(256, Math.min(32768, request.maxTokens ?? 6000));
    const warnings: string[] = [];
    let retrievalFilter = await resolvedDocumentFilter(ownerId, request, restriction);
    let lexicalQueries = [query];
    let routing: CategoryRoutingResult = { mode: 'auto', candidateCategories: 0, selectedCategories: [], skippedUnclassifiedDocuments: 0 };
    if (routing.mode === 'auto' && retrievalFilter) {
      const routingStarted = performance.now();
      const routed = await routeCategories(ownerId, query, retrievalFilter, signal);
      timings.routingMs = Math.round(performance.now() - routingStarted);
      retrievalFilter = routed.filter;
      judge = routed.judge;
      timings.routingModelMs = routed.routingModelMs;
      routing = routed.routing;
      lexicalQueries = routed.lexicalQueries;
      warnings.push(...routed.warnings);
    }
    const documents = await readScopedDocuments(retrievalFilter);
    const empty = (): SearchResponse => ({ query, results: [], evidenceStatus: 'insufficient', retrievalMode: 'hybrid', degraded: warnings.length > 0, warnings, routing, timings: { ...timings },
      elapsedMs: Date.now() - started, scope: { documents: documents.length, knowledgeBases: new Set(documents.map((document) => document.knowledgeBaseId)).size }, truncated: false });
    if (conservativeTokenCount(JSON.stringify(empty())) > maxTokens) {
      throw message('RESPONSE_BUDGET_TOO_SMALL', '路由诊断信息已超过返回预算，请增大 maxTokens 后重试。');
    }
    if (!documents.length) return empty();
    signal?.throwIfAborted();
    const byDocument = new Map(documents.map((document) => [document._id, document]));
    const modelGroups = new Map<string, { model: ModelContext; documents: DocumentRecord[] }>();
    for (const kbId of new Set(documents.map((document) => document.knowledgeBaseId))) {
      const model = await getModel(ownerId, kbId);
      const group = modelGroups.get(model.knowledgeBase.fingerprint) ?? { model, documents: [] };
      group.documents.push(...documents.filter((document) => document.knowledgeBaseId === kbId));
      modelGroups.set(model.knowledgeBase.fingerprint, group);
    }
    let keywordIds: string[] = [];
    let navigationDocumentIds: string[] = [];
    let lexicalSucceeded = false;
    let vectorSucceeded = false;
    const candidateDocumentIds = new Set<string>();
    const groups = [...modelGroups.values()];
    const semanticLists: string[][] = groups.map(() => []);
    const semanticWarnings: Array<string | undefined> = groups.map(() => undefined);
    const keywordLists: string[][] = lexicalQueries.map(() => []);
    const navigationBodyLists: string[][] = lexicalQueries.map(() => []);
    const navigationLists: string[][] = lexicalQueries.map(() => []);
    let lexicalFailed = false;
    const recallController = new AbortController();
    const recallSignal = AbortSignal.any([recallController.signal, ...(signal ? [signal] : [])]);
    const settleRecall = async <T>(tasks: Promise<T>[], controller = recallController): Promise<T[]> => {
      try { return await Promise.all(tasks); }
      catch (error) {
        controller.abort(error);
        // Authentication is fatal for the whole search, even when it originates
        // inside a keyword pair whose response cleanup is still pending.
        if (error instanceof AppError && error.code === 'LEXICAL_AUTH_FAILED') recallController.abort(error);
        // Aborting a request is asynchronous. Keep every sibling attached until
        // its response/body cleanup has finished before returning to the caller.
        await Promise.allSettled(tasks);
        throw controller.signal.reason;
      }
    };
    const runLexical = async () => {
      const lexicalStarted = performance.now();
      // Keep language-query slots stable even when keyword and vector requests overlap.
      try {
        await settleRecall(lexicalQueries.map(async (lexicalQuery, queryIndex) => {
          // A recoverable keyword failure only cancels its paired keyword request,
          // leaving the independent semantic fallback available.
          const queryController = new AbortController();
          const querySignal = AbortSignal.any([recallSignal, queryController.signal]);
          try {
            const keywordQuery = normalizeKnowledgeLexicalQuery(lexicalQuery);
            const body: LexicalResponse = { hits: [] };
            const navigation: LexicalResponse = { hits: [] };
            // Bound filter depth. Every batch retains the owner and exact revision.
            for (let offset = 0; offset < documents.length; offset += 200) {
              querySignal.throwIfAborted();
              const subset = documents.slice(offset, offset + 200);
              const filters = [`ownerId = ${JSON.stringify(ownerId)}`, '(' + subset.map(document =>
                `(documentId = ${JSON.stringify(document._id)} AND revision = ${JSON.stringify(document.revision)})`).join(' OR ') + ')'];
              const result = await settleRecall([
                meili<LexicalResponse>(`/indexes/${chunksIndex}/search`, { q: keywordQuery, filter: filters, limit: 30, showRankingScore: true, attributesToRetrieve: ['id', 'documentId', 'revision'] }, 'POST', querySignal),
                meili<LexicalResponse>(`/indexes/${documentsIndex}/search`, { q: keywordQuery, filter: filters, limit: 6, showRankingScore: true, attributesToRetrieve: ['id', 'documentId', 'revision'] }, 'POST', querySignal),
              ], queryController);
              body.hits.push(...result[0].hits); navigation.hits.push(...result[1].hits);
            }
            const order = (a: LexicalHit, b: LexicalHit) => (b._rankingScore ?? 0) - (a._rankingScore ?? 0);
            body.hits = body.hits.sort(order).slice(0, 30);
            navigation.hits = navigation.hits.sort(order).slice(0, 6);
            const validHit = (hit: LexicalHit) => byDocument.get(hit.documentId)?.revision === hit.revision;
            keywordLists[queryIndex] = body.hits.filter(validHit).map(hit => { candidateDocumentIds.add(hit.documentId); return hit.id; });
            navigationLists[queryIndex] = navigation.hits.filter(validHit).map(hit => { candidateDocumentIds.add(hit.documentId); return hit.documentId; });
            lexicalSucceeded = true;
            // A document-title hit may be buried beneath another document's
            // chunks in the global body lane. Search only the navigated subset
            // once more, retaining the original global ranking and exact scope.
            const navigated = [...new Set(navigationLists[queryIndex])].slice(0, 6)
              .map(id => byDocument.get(id)!);
            if (navigated.length && navigated.length < documents.length) {
              querySignal.throwIfAborted();
              const filters = [`ownerId = ${JSON.stringify(ownerId)}`, '(' + navigated.map(document =>
                `(documentId = ${JSON.stringify(document._id)} AND revision = ${JSON.stringify(document.revision)})`).join(' OR ') + ')'];
              const supplemental = await meili<LexicalResponse>(`/indexes/${chunksIndex}/search`, {
                q: keywordQuery, filter: filters, limit: 30, showRankingScore: true,
                attributesToRetrieve: ['id', 'documentId', 'revision'],
              }, 'POST', querySignal);
              for (const hit of supplemental.hits.slice(0, 30).filter(validHit)) {
                // Recheck the narrower navigation set even if the index returns
                // an unexpected document that is valid in the global scope.
                if (!navigated.some(document => document._id === hit.documentId)) continue;
                candidateDocumentIds.add(hit.documentId);
                if (!navigationBodyLists[queryIndex].includes(hit.id)) navigationBodyLists[queryIndex].push(hit.id);
              }
            }
          } catch (error) {
            if (signal?.aborted) throw message('OPERATION_CANCELLED', '检索已取消。', 499);
            recallSignal.throwIfAborted();
            if (error instanceof AppError && error.code === 'LEXICAL_AUTH_FAILED') throw error;
            lexicalFailed = true;
          }
        }));
      } finally { timings.lexicalMs = Math.round(performance.now() - lexicalStarted); }
    };
    const runSemantic = async () => {
      const semanticStarted = performance.now();
      let cursor = 0;
      try {
        await settleRecall(Array.from({ length: Math.min(2, groups.length) }, async () => {
          while (cursor < groups.length) {
            recallSignal.throwIfAborted();
            const groupIndex = cursor++;
            const { model, documents: grouped } = groups[groupIndex];
            const groupDocuments = new Map(grouped.map(document => [document._id, document]));
            try {
              const embeddingStarted = performance.now();
              const embedded = await embed(model.provider, model.key, model.knowledgeBase.embeddingModel.modelId, [normalizeKnowledgeRetrievalEntities(query)], model.dimensions, recallSignal);
              timings.embeddingMs += Math.round(performance.now() - embeddingStarted);
              const vectorStarted = performance.now();
              const hits = await parserRequest<VectorHit[]>('/vectors/query', { ownerId, documentIds: grouped.map((document) => document._id), fingerprint: model.knowledgeBase.fingerprint,
                vector: embedded.vectors[0], limit: 30, revisions: Object.fromEntries(grouped.map((document) => [document._id, document.revision])) }, recallSignal);
              timings.vectorStoreMs += Math.round(performance.now() - vectorStarted);
              if (!Array.isArray(hits)) throw message('VECTOR_RESPONSE_INVALID', '向量服务响应无效。', 502);
              const ordered = hits.filter((hit) => groupDocuments.get(hit.documentId)?.revision === hit.revision && Number.isFinite(hit.distance))
                .sort((left, right) => left.distance - right.distance || left.id.localeCompare(right.id));
              semanticLists[groupIndex] = ordered.map((hit) => { candidateDocumentIds.add(hit.documentId); return hit.id; });
              vectorSucceeded = true;
            } catch (error) {
              if (signal?.aborted) throw message('OPERATION_CANCELLED', '检索已取消。', 499);
              recallSignal.throwIfAborted();
              const recoverable = error instanceof ProviderError ? recoverableProviderCodes.has(error.code) : error instanceof AppError && error.code === 'VECTOR_STORE_UNAVAILABLE';
              if (!recoverable) throw error;
              semanticWarnings[groupIndex] = '部分语义检索暂时不可用，本次使用当前文档版本的可用证据。';
            }
          }
        }));
      } finally { timings.semanticMs = Math.round(performance.now() - semanticStarted); }
    };
    await settleRecall([runLexical(), runSemantic()]);
    // Reserve independent bounded lanes. Interleaving two full bilingual global
    // lists first must not consume every slot before navigation supplements.
    const globalKeywordIds = interleaveKnowledgeRanks(keywordLists, 30);
    const globalKeywordSet = new Set(globalKeywordIds);
    keywordIds = [...globalKeywordIds, ...interleaveKnowledgeRanks(
      navigationBodyLists.map(list => list.filter(id => !globalKeywordSet.has(id))), 30)];
    navigationDocumentIds = interleaveKnowledgeRanks(navigationLists, 6);
    if (lexicalFailed) warnings.push(lexicalSucceeded ? '部分关键词检索暂时不可用，本次使用可用的检索证据。' : '关键词检索暂时不可用，本次仅使用可用的语义证据。');
    for (const warning of semanticWarnings) if (warning) warnings.push(warning);
    if (!lexicalSucceeded && !vectorSucceeded) throw message('RETRIEVAL_UNAVAILABLE', '关键词和语义检索均暂时不可用，请稍后重试。', 503);
    const evidenceStarted = performance.now();
    const manifests = await Promise.all([...candidateDocumentIds].sort().map((id) => readManifest(byDocument.get(id)!)));
    for (const documentId of navigationDocumentIds) {
      const manifest = manifests.find((candidate) => candidate.documentId === documentId);
      const first = manifest?.chunks.find((chunk) => chunk.sourceType !== 'TABLE') ?? manifest?.chunks[0];
      // A cover/introduction fallback only fills spare slots; it cannot evict
      // actual body hits or grow the combined keyword lanes beyond their cap.
      if (first && !keywordIds.includes(first.id) && keywordIds.length < 60) keywordIds.push(first.id);
    }
    // Distances from different embedding spaces are never compared. Interleave their ranked lists.
    const semanticIds: string[] = [];
    for (let rank = 0; rank < 30; rank++) for (const list of semanticLists) if (list[rank]) semanticIds.push(list[rank]);
    const fusionStarted = performance.now();
    const ranks = fuseKnowledgeRanks(keywordIds, semanticIds);
    timings.fusionMs = Math.round(performance.now() - fusionStarted);
    const response = empty();
    response.retrievalMode = lexicalSucceeded && vectorSucceeded ? 'hybrid' : vectorSucceeded ? 'vector' : 'lexical';
    response.degraded = warnings.length > 0;
    const framing = conservativeTokenCount(JSON.stringify(response)) + 128;
    const selected = selectKnowledgeEvidence({ manifests, ranks, query, relevanceQuery: lexicalQueries.join('\n'), tokenBudget: Math.max(0, maxTokens - framing),
      countTokens: conservativeTokenCount, topK, navigationDocumentIds });
    const finalScope = new Map((await readScopedDocuments(retrievalFilter && { $and: [retrievalFilter,
      { _id: { $in: documents.map(document => document._id) } }] })).map((document) => [document._id, document]));
    response.results = selected.evidence.flatMap((item) => {
      const document = finalScope.get(item.documentId);
      if (!document || document.revision !== item.retrievalRevision) return [];
      return [{ id: evidenceId(ownerId, { documentId: document._id, revision: item.retrievalRevision, chunkId: item.chunkId, mode: item.mode }),
        knowledgeBaseId: document.knowledgeBaseId, documentId: document._id, filename: document.filename, revision: item.retrievalRevision,
        text: item.text, score: item.score, scoreType: 'rrf' as const, methods: item.methods, mode: item.mode, sectionPath: item.sectionPath,
        ...(item.pageStart != null ? { pageStart: item.pageStart } : item.page != null ? { pageStart: item.page } : {}),
        ...(item.pageEnd != null ? { pageEnd: item.pageEnd } : {}), ...(item.tableId ? { tableId: item.tableId } : {}), ...(item.tableCaption ? { tableCaption: item.tableCaption } : {}) }];
    });
    response.candidateCount = response.results.length;
    response.truncated = response.results.length < ranks.length;
    timings.evidenceMs = Math.round(performance.now() - evidenceStarted);
    const verificationStarted = performance.now();
    const checked = await checkEvidenceSupport(query, response.results, judge, signal);
    timings.verificationMs = Math.round(performance.now() - verificationStarted);
    response.evidenceStatus = checked.status;
    response.results = checked.results;
    if (response.results.length && judge && retrievalFilter) {
      // Recheck publication and scope after waiting for the remote model.
      const fresh = await readScopedDocuments({ $and: [retrievalFilter,
        { _id: { $in: response.results.map(item => item.documentId) } }] });
      const revisions = new Map(fresh.map(doc => [doc._id, doc.revision]));
      response.results = response.results.filter(item => revisions.get(item.documentId) === item.revision);
      if (!response.results.length) response.evidenceStatus = 'insufficient';
    }
    if (checked.status === 'unverified') response.degraded = true;
    response.timings = { ...timings };
    response.elapsedMs = Date.now() - started;
    while (response.results.length && conservativeTokenCount(JSON.stringify(response)) > maxTokens) { response.results.pop(); response.truncated = true; }
    if (!response.results.length && response.evidenceStatus === 'supported') response.evidenceStatus = 'insufficient';
    return response;
  }

  async function fetchEvidence(ownerId: string, id: string, restriction?: SearchScope): Promise<Evidence> {
    const identity = parseEvidenceId(ownerId, id);
    const document = await db.documents.findOne({ _id: identity.documentId, ownerId, status: 'ready', revision: identity.revision, deleteRequested: { $ne: true } });
    if (!document || !(await resolvedScope(ownerId, { knowledgeBaseIds: [document.knowledgeBaseId], documentIds: [document._id] }, restriction)).length)
      throw message('EVIDENCE_NOT_FOUND', '证据不存在、版本已更新或不在调用范围内。', 404);
    const manifest = await readManifest(document);
    const chunk = manifest.chunks.find((candidate) => candidate.id === identity.chunkId);
    if (!chunk) throw message('EVIDENCE_NOT_FOUND', '证据不存在。', 404);
    const table = chunk.sourceType === 'TABLE' ? manifest.blocks.find((block) => block.kind === 'table' && (block.tableId ?? block.id) === (chunk.tableId ?? chunk.blockIds[0])) : undefined;
    const expanded = table ? serializeKnowledgeTable(table) : manifest.blocks.filter((block) => block.sectionId === chunk.sectionId).map(serializeKnowledgeTable).join('\n\n');
    const text = conservativeTokenCount(expanded) <= 16384 ? expanded : chunk.rawText;
    const mode = table ? 'TABLE' : text === chunk.rawText ? 'CHUNK' : 'SECTION';
    const current = await db.documents.findOne({ _id: document._id, ownerId, revision: identity.revision, status: 'ready', deleteRequested: { $ne: true } });
    if (!current || !(await resolvedScope(ownerId, { knowledgeBaseIds: [document.knowledgeBaseId], documentIds: [document._id] }, restriction)).length) throw message('EVIDENCE_NOT_FOUND', '证据版本或范围已变化，请重新检索。', 404);
    return { id, knowledgeBaseId: document.knowledgeBaseId, documentId: document._id, filename: document.filename, revision: identity.revision,
      text, score: 0, scoreType: 'rrf', methods: [], mode, sectionPath: chunk.sectionPath,
      ...(chunk.pageStart != null ? { pageStart: chunk.pageStart } : {}), ...(chunk.pageEnd != null ? { pageEnd: chunk.pageEnd } : {}),
      ...(chunk.tableId ? { tableId: chunk.tableId } : {}), ...(chunk.tableCaption ? { tableCaption: chunk.tableCaption } : {}) };
  }

  async function previewSource(ownerId: string, id: string, restriction?: SearchScope) {
    if (closing) throw message('SERVICE_STOPPING', '服务正在停止。', 503);
    const identity = parseEvidenceId(ownerId, id);
    const revalidate = async () => {
      const document = await db.documents.findOne({ _id: identity.documentId, ownerId, status: 'ready',
        revision: identity.revision, deleteRequested: { $ne: true } });
      if (!document || !(await resolvedScope(ownerId, { knowledgeBaseIds: [document.knowledgeBaseId], documentIds: [document._id] }, restriction)).length)
        throw message('EVIDENCE_NOT_FOUND', '证据不存在、版本已更新或不在调用范围内。', 404);
      return document;
    };
    const document = await revalidate();
    const fingerprint = async () => {
      const file = artifactFile(document, identity.revision);
      if (document.artifactPath !== file) throw message('ARTIFACT_INVALID', '文档解析产物无效，请重建索引。', 503);
      const info = await lstat(file, { bigint: true }).catch(() => null);
      if (!info?.isFile() || info.isSymbolicLink() || info.size > 48n * 1024n * 1024n)
        throw message('ARTIFACT_INVALID', '文档解析产物不可读取，请重建索引。', 503);
      return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
    };
    const version = await fingerprint();
    const key = `${ownerId}:${document._id}:${identity.revision}:${identity.chunkId}:${identity.mode}`;
    for (const [cacheKey, entry] of previewMetadataCache) if (entry.expires < Date.now()) previewMetadataCache.delete(cacheKey);
    const cached = previewMetadataCache.get(key);
    let metadata: PreviewMetadata;
    if (cached?.fingerprint === version) {
      previewMetadataCache.delete(key); previewMetadataCache.set(key, cached);
      metadata = cached.value;
    } else {
      if (cached) previewMetadataCache.delete(key);
      const loadKey = `${key}:${version}`;
      let load = previewMetadataLoads.get(loadKey);
      if (!load) {
        // Coalesce cold evidence loads before reading/parsing the large index
        // artifact. Keep only the bounded UI projection, never the manifest.
        if (previewMetadataLoads.size >= 4) throw message('PREVIEW_BUSY', '预览任务较多，请稍后重试。', 429);
        let promise!: Promise<PreviewMetadata>;
        promise = (async () => {
          const manifest = await readManifest(document);
          const chunk = manifest.chunks.find(candidate => candidate.id === identity.chunkId);
          if (!chunk) throw message('EVIDENCE_NOT_FOUND', '证据不存在。', 404);
          const value = { preview: buildEvidencePreview({ manifest, chunk, mode: identity.mode, filename: document.filename }),
            window: evidencePreviewPageWindow(manifest, chunk) };
          await revalidate();
          if (await fingerprint() !== version) throw message('PREVIEW_UPDATED', '文档预览已更新，请重试。', 409);
          if (closing) throw message('SERVICE_STOPPING', '服务正在停止。', 503);
          const bytes = Buffer.byteLength(JSON.stringify(value));
          // Keep only live, size-bounded initializations in the private cache.
          if (previewMetadataLoads.get(loadKey) === promise && bytes <= 8 * 1024 * 1024) {
            previewMetadataCache.delete(key);
            previewMetadataCache.set(key, { value, fingerprint: version, bytes, expires: Date.now() + 15 * 60_000 });
            while (previewMetadataCache.size > 16 || [...previewMetadataCache.values()].reduce((sum, entry) => sum + entry.bytes, 0) > 8 * 1024 * 1024)
              previewMetadataCache.delete(previewMetadataCache.keys().next().value!);
          }
          return value;
        })();
        load = promise;
        previewMetadataLoads.set(loadKey, promise);
        void promise.finally(() => { if (previewMetadataLoads.get(loadKey) === promise) previewMetadataLoads.delete(loadKey); }).catch(() => {});
      }
      metadata = await load;
    }
    return { identity, document, ...metadata, revalidate };
  }

  async function fetchEvidencePreview(ownerId: string, id: string, restriction?: SearchScope, signal?: AbortSignal): Promise<EvidencePreview> {
    signal?.throwIfAborted();
    const source = await previewSource(ownerId, id, restriction);
    await source.revalidate();
    signal?.throwIfAborted();
    return source.preview;
  }

  function previewSlot<T>(laneName: keyof typeof previewLanes, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    if (closing) return Promise.reject(message('SERVICE_STOPPING', '服务正在停止。', 503));
    signal.throwIfAborted();
    const lane = previewLanes[laneName];
    if (lane.active >= lane.limit && lane.queue.length >= 8)
      return Promise.reject(message('PREVIEW_BUSY', '预览任务较多，请稍后重试。', 429));
    return new Promise<T>((resolve, reject) => {
      const entry = {
        cancel: () => {
          const index = lane.queue.indexOf(entry);
          if (index >= 0) lane.queue.splice(index, 1);
          signal.removeEventListener('abort', entry.cancel);
          reject(signal.reason);
        },
        start: () => {
          signal.removeEventListener('abort', entry.cancel);
          if (signal.aborted) { reject(signal.reason); lane.queue.shift()?.start(); return; }
          lane.active++;
          void work().then(resolve, reject).finally(() => { lane.active--; lane.queue.shift()?.start(); });
        },
      };
      signal.addEventListener('abort', entry.cancel, { once: true });
      if (lane.active < lane.limit) entry.start(); else lane.queue.push(entry);
    });
  }

  function waitForPreview<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    signal.throwIfAborted();
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(message('OPERATION_CANCELLED', '预览已取消。', 499));
      signal.addEventListener('abort', abort, { once: true });
      promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
  }

  async function fetchEvidencePdfPreview(ownerId: string, id: string, page: number, restriction?: SearchScope, signal?: AbortSignal, locate = true): Promise<EvidencePdfPreview> {
    signal?.throwIfAborted();
    const source = await previewSource(ownerId, id, restriction);
    if (!source.document.filename.toLowerCase().endsWith('.pdf')) throw message('PREVIEW_FORMAT_INVALID', '此文件使用内容预览。');
    const { window } = source;
    if (!Number.isSafeInteger(page) || page < window.previewPageStart || page > window.previewPageEnd ||
        source.preview.pageCount != null && page > source.preview.pageCount)
      throw message('PREVIEW_PAGE_INVALID', '预览页码超出文档范围。');
    const preview = locate ? source.preview : undefined;
    const pageTargets = preview?.blocks.filter(block => block.highlight &&
      (block.sourceLocations?.some(location => location.page === page) ||
        block.pageStart != null && block.pageStart <= page && (block.pageEnd ?? block.pageStart) >= page)) ?? [];
    const unknownTargets = preview?.truncated || preview?.blocks.some(block => block.highlight && block.pageStart == null && !block.sourceLocations?.length);
    const nativeGeometry = preview && !unknownTargets && pageTargets.length > 0 &&
      pageTargets.every(block => block.sourceLocations?.some(location => location.page === page));
    // Geometry-free images and derived localization have separate cache lanes:
    // another chunk on this page may still need the bounded locator fallback.
    // A neighboring context page with no known hit needs its image only. A
    // truncated/unknown-page target conservatively retains localization.
    const needsLocation = locate && !nativeGeometry && (pageTargets.length > 0 || Boolean(unknownTargets));
    const key = `${ownerId}:${source.document._id}:${source.identity.revision}:${PDF_PREVIEW_RENDERER_VERSION}:${needsLocation ? 'derived' : 'native'}:${page}`;
    // Authorize above and revalidate below even on cache hits. A hot page must
    // bypass resource queues without bypassing ownership or revision checks.
    for (const [cacheKey, entry] of previewCache) if (entry.expires < Date.now()) previewCache.delete(cacheKey);
    const cached = previewCache.get(key);
    if (cached) {
      previewCache.delete(key); previewCache.set(key, cached);
      await source.revalidate();
      signal?.throwIfAborted();
      return cached.value;
    }
    let job = previewJobs.get(key);
    if (job?.controller.signal.aborted) { previewJobs.delete(key); job = undefined; }
    if (!job) {
      const controller = new AbortController();
      // This deadline includes queueing and must win over the parser's own
      // timeout so a slow preview is reported as PREVIEW_TIMEOUT, not as an
      // unrelated vector-service outage.
      const operation = AbortSignal.any([controller.signal, AbortSignal.timeout(40000)]);
      const promise = previewSlot(needsLocation ? 'locate' : 'image', operation, async () => {
        await source.revalidate();
        operation.throwIfAborted();
        for (const [cacheKey, entry] of previewCache) if (entry.expires < Date.now()) previewCache.delete(cacheKey);
        const cached = previewCache.get(key);
        if (cached) {
          previewCache.delete(key); previewCache.set(key, cached);
          await source.revalidate();
          operation.throwIfAborted();
          return cached.value;
        }
        const expected = path.join(privateDirectory(ownerId, source.document._id, 'originals'), 'source.pdf');
        const absolute = path.resolve(source.document.filePath);
        const info = await lstat(absolute).catch(() => null);
        if (absolute !== expected || !info?.isFile() || info.isSymbolicLink() || info.size > 15 * 1024 * 1024 ||
            await realpath(absolute) !== absolute) throw message('FILE_SCOPE_INVALID', '文件路径不可用。', 403);
        const bytes = await readFile(absolute, { signal: operation });
        await source.revalidate();
        const form = new FormData();
        form.append('file', new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }), 'source.pdf');
        form.append('page', String(page));
        form.append('locate', needsLocation ? 'true' : 'false');
        let result: EvidencePdfPreview;
        try { result = validateEvidencePdfPreview(await parserRequest('/preview/pdf', form, operation, 45000, MAX_PDF_PREVIEW_BYTES), page); }
        catch (error) {
          operation.throwIfAborted();
          if (error instanceof AppError) throw error;
          throw message('PREVIEW_RESPONSE_INVALID', '文档预览服务返回无效结果。', 502);
        }
        await source.revalidate();
        operation.throwIfAborted();
        // UI-only cache stays process-private and bounded independently of the
        // number of documents. No image data is persisted in chat or artifacts.
        previewCache.set(key, { value: result, bytes: Buffer.byteLength(JSON.stringify(result)), expires: Date.now() + 15 * 60_000 });
        while (previewCache.size > 32 || [...previewCache.values()].reduce((sum, entry) => sum + entry.bytes, 0) > 64 * 1024 * 1024)
          previewCache.delete(previewCache.keys().next().value!);
        return result;
      });
      job = { controller, consumers: 0, promise };
      previewJobs.set(key, job);
      void promise.finally(() => { if (previewJobs.get(key)?.promise === promise) previewJobs.delete(key); }).catch(() => {});
    }
    const active = job;
    active.consumers++;
    try {
      const result = await waitForPreview(active.promise, signal);
      await source.revalidate();
      signal?.throwIfAborted();
      return result;
    } catch (error) {
      if (signal?.aborted) throw message('OPERATION_CANCELLED', '预览已取消。', 499);
      if (error instanceof Error && error.name === 'TimeoutError') throw message('PREVIEW_TIMEOUT', '文档预览超时，请稍后重试。', 504);
      throw error;
    } finally {
      active.consumers--;
      if (!active.consumers) active.controller.abort(message('OPERATION_CANCELLED', '预览已取消。', 499));
    }
  }

  async function uploadFiles(ownerId: string, kbId: string, files: Upload[], categoryId: string | null): Promise<KnowledgeDocument[]> {
    if (closing || removingKnowledgeBases.has(kbId)) throw message('KNOWLEDGE_BASE_BUSY', '知识库正在停止或删除。', 409);
    if (!files.length || files.length > 10) throw message('UPLOAD_LIMIT', '单次请求最多上传 10 份文件。', 429);
    await getModel(ownerId, kbId);
    if (categoryId !== null && !await db.categories.findOne({ _id: categoryId, ownerId, knowledgeBaseId: kbId })) throw message('CATEGORY_NOT_FOUND', '分类不存在或不属于该知识库。', 404);
    for (const file of files) {
      const ext = path.extname(file.originalname).toLowerCase();
      const staged = file.path && path.relative(path.join(config.dataDirectory, 'uploads'), path.resolve(file.path));
      if (!fileTypes.has(ext) || path.basename(file.originalname).length > 240 || !file.size || file.size > 15 * 1024 * 1024 ||
        (file.buffer ? file.buffer.length !== file.size : !file.path || !staged || staged.startsWith('..') || path.isAbsolute(staged) || (await stat(file.path)).size !== file.size) ||
        (file.uploadId && !/^[a-f0-9-]{36}$/i.test(file.uploadId))) throw message('FILE_INVALID', '仅支持不超过 15 MiB 的 PDF、DOCX、Markdown 和 TXT 文件。');
    }
    const prepared = await Promise.all(files.map(async file => ({ file, sourceHash: await uploadContentHash(file),
      id: file.uploadId ? uploadDocumentId(ownerId, kbId, file.uploadId) : randomUUID(),
      filename: path.basename(file.originalname).replace(/[\x00-\x1f]/g, '').slice(0, 240) })));
    const fresh = [] as typeof prepared;
    const existing = new Map<string, DocumentRecord>();
    for (const item of prepared) {
      const record = await db.documents.findOne({ _id: item.id, ownerId, knowledgeBaseId: kbId });
      if (!record) { fresh.push(item); continue; }
      if (record.deleteRequested || record.sourceHash !== item.sourceHash || record.filename !== item.filename) throw message('UPLOAD_ID_CONFLICT', '该上传标识已用于其他文件，请重新选择文件。', 409);
      existing.set(item.id, record);
    }
    const pending = await db.documents.aggregate<{ count: number; bytes: number }>([
      { $match: { indexTask: { $exists: true }, deleteRequested: { $ne: true } } },
      { $group: { _id: null, count: { $sum: 1 }, bytes: { $sum: '$bytes' } } },
    ]).next();
    const newBytes = fresh.reduce((sum, item) => sum + item.file.size, 0);
    if ((pending?.count ?? 0) + fresh.length > config.maxQueuedDocuments || (pending?.bytes ?? 0) + newBytes > config.maxPendingBytes) throw message('INDEX_QUEUE_FULL', '待处理文件已达到容量上限，请等待部分文件完成后重试。', 429);
    const disk = await statfs(config.dataDirectory);
    if (fresh.length && disk.bavail * disk.bsize < config.minDiskFreeBytes + newBytes) throw message('STORAGE_BUSY', '文件存储空间不足，请稍后重试或清理文件。', 507);
    const result: KnowledgeDocument[] = [];
    for (const item of prepared) {
      const { id, filename, sourceHash, file } = item;
      if (existing.has(id)) { result.push(publicDocument(existing.get(id)!)); continue; }
      const directory = privateDirectory(ownerId, id, 'originals');
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const filePath = path.join(directory, `source${path.extname(filename).toLowerCase()}`);
      const task = scheduler.newTask();
      const document: DocumentRecord = { _id: id, ownerId, knowledgeBaseId: kbId, categoryId, filename, filePath, sourceHash,
        ...(file.uploadId && { uploadId: file.uploadId }), indexTask: task, indexingRunId: task.runId,
        bytes: file.size, mimeType: file.mimetype, status: 'pending', chunkCount: 0, revision: null, error: null, createdAt: now(), updatedAt: now() };
      // The immutable original is durable before the single document+task insert.
      // An uncertain Mongo result keeps this file so an idempotent retry can recover it.
      const originalExists = await stat(filePath).then(() => true, () => false);
      if (originalExists) {
        if (await uploadContentHash({ path: filePath }) !== sourceHash) throw message('UPLOAD_ID_CONFLICT', '上传文件校验不一致，请重新选择文件。', 409);
      } else if (file.buffer) await writeFile(filePath, file.buffer, { mode: 0o600, flag: 'wx' });
      else await rename(file.path!, filePath);
      await db.documents.insertOne(document);
      result.push(publicDocument(document));
    }
    scheduler.wake();
    return result;
  }

  async function upload(ownerId: string, kbId: string, files: Upload[], categoryId: string | null): Promise<KnowledgeDocument[]> {
    return withCategoryMutation(ownerId, kbId, () => uploadFiles(ownerId, kbId, files, categoryId));
  }

  async function removeDocumentFiles(ownerId: string, documentId: string): Promise<void> {
    for (const key of previewCache.keys()) if (key.startsWith(`${ownerId}:${documentId}:`)) previewCache.delete(key);
    for (const key of previewMetadataCache.keys()) if (key.startsWith(`${ownerId}:${documentId}:`)) previewMetadataCache.delete(key);
    for (const [key, job] of previewJobs) if (key.startsWith(`${ownerId}:${documentId}:`)) job.controller.abort(message('EVIDENCE_NOT_FOUND', '文档已删除。', 404));
    const document = await db.documents.findOneAndUpdate({ _id: documentId, ownerId }, { $set: { status: 'deleting', deleteRequested: true, updatedAt: now() } }, { returnDocument: 'after' });
    if (!document) throw message('DOCUMENT_NOT_FOUND', '文件不存在。', 404);
    await scheduler.cancel(documentId);
    await deleteRevision(ownerId, documentId);
    await rm(privateDirectory(ownerId, documentId, 'artifacts'), { recursive: true, force: true });
    await rm(privateDirectory(ownerId, documentId, 'originals'), { recursive: true, force: true });
    await db.documents.deleteOne({ _id: documentId, ownerId, deleteRequested: true });
    // A load which revalidated just before deletion began may have completed
    // during cleanup; clear its projection again after the document is gone.
    for (const key of previewMetadataCache.keys()) if (key.startsWith(`${ownerId}:${documentId}:`)) previewMetadataCache.delete(key);
  }

  async function removeDocument(ownerId: string, documentId: string): Promise<void> {
    const document = await db.documents.findOne({ _id: documentId, ownerId });
    if (!document) throw message('DOCUMENT_NOT_FOUND', '文件不存在。', 404);
    await withCategoryMutation(ownerId, document.knowledgeBaseId, () => removeDocumentFiles(ownerId, documentId));
  }

  async function reindex(ownerId: string, documentId: string): Promise<void> {
    const document = await db.documents.findOne({ _id: documentId, ownerId, deleteRequested: { $ne: true } });
    if (!document) throw message('DOCUMENT_NOT_FOUND', '文件不存在。', 404);
    await withCategoryMutation(ownerId, document.knowledgeBaseId, () => enqueue(ownerId, documentId));
  }

  async function removeKnowledgeBase(ownerId: string, kbId: string): Promise<void> {
    await withCategoryMutation(ownerId, kbId, async () => {
      removingKnowledgeBases.add(kbId);
      try {
        for await (const document of db.documents.find({ ownerId, knowledgeBaseId: kbId })) await removeDocumentFiles(ownerId, document._id);
        await db.categories.deleteMany({ ownerId, knowledgeBaseId: kbId });
        await db.knowledgeBases.deleteOne({ _id: kbId, ownerId });
      } finally { removingKnowledgeBases.delete(kbId); }
    });
  }

  function blockRebuild(ownerId: string, kbId: string): void {
    rebuildBlocks.set(kbId, ownerId);
    removingKnowledgeBases.add(kbId);
  }

  function unblockRebuild(kbId: string): void {
    rebuildBlocks.delete(kbId);
    removingKnowledgeBases.delete(kbId);
    if (schedulerStarted && !closing) scheduler.wake();
  }

  /** Called only while the owner's existing KB mutation lock is held. */
  async function finishRebuildIntent(ownerId: string, kbId: string): Promise<void> {
    const base = await db.knowledgeBases.findOne({ _id: kbId, ownerId });
    if (!base) { unblockRebuild(kbId); return; }
    const intent = base.rebuildIntent;
    if (!intent) { unblockRebuild(kbId); return; }
    blockRebuild(ownerId, kbId);
    const task: IndexTask = { runId: intent.runId, phase: 'parse', state: 'queued', attempt: 0,
      retryAt: intent.createdAt, createdAt: intent.createdAt, preserveReady: false, fingerprint: intent.fingerprint };
    // A partial/uncertain bulk result is replayable. Existing tasks for this
    // exact intent keep their identity and progress instead of being reset.
    await db.documents.updateMany({ ownerId, knowledgeBaseId: kbId, deleteRequested: { $ne: true }, indexingRunId: { $ne: intent.runId } }, {
      $set: { status: 'pending', error: null, indexTask: task, indexingRunId: intent.runId, updatedAt: now() },
    });
    const changed = await db.knowledgeBases.updateOne({ _id: kbId, ownerId, 'rebuildIntent.runId': intent.runId }, {
      $set: { embeddingModel: intent.selection, fingerprint: intent.fingerprint, updatedAt: now(),
        ...(intent.dimensions ? { dimensions: intent.dimensions } : {}) },
      $unset: { rebuildIntent: '', ...(intent.dimensions ? {} : { dimensions: '' }) },
    });
    if (!changed.matchedCount) throw message('KNOWLEDGE_BASE_CONFLICT', '知识库重建状态已变化，请稍后重试。', 409);
    unblockRebuild(kbId);
  }

  async function recoverRebuildIntents(): Promise<void> {
    // Discover every persistent intent before dispatching any restored tasks.
    // Also revisit an in-memory block after an uncertain intent write: Mongo
    // may have rejected that write, in which case it is safe to release it.
    for await (const base of db.knowledgeBases.find({ rebuildIntent: { $exists: true } }, { projection: { _id: 1, ownerId: 1 } }).batchSize(100)) blockRebuild(base.ownerId, base._id);
    for (const [kbId, ownerId] of [...rebuildBlocks]) {
      if (closing) return;
      try { await withCategoryMutation(ownerId, kbId, () => finishRebuildIntent(ownerId, kbId), true); }
      catch (error) {
        if (error instanceof AppError && error.code === 'KNOWLEDGE_BASE_NOT_FOUND') unblockRebuild(kbId);
        // The persisted intent and dispatch block survive transient Mongo
        // failures. A later maintenance pass or initialization retries it.
      }
    }
  }

  function maintainRebuildIntents(): void {
    if (closing || maintenanceRunning) return;
    maintenanceRunning = true;
    maintenanceDone = recoverRebuildIntents().catch(() => {}).finally(() => { maintenanceRunning = false; });
  }

  async function rebindKnowledgeBase(ownerId: string, kbId: string, selection: ModelSelection): Promise<void> {
    await withCategoryMutation(ownerId, kbId, async () => {
      const knowledgeBase = await db.knowledgeBases.findOne({ _id: kbId, ownerId });
      if (!knowledgeBase) throw message('KNOWLEDGE_BASE_NOT_FOUND', '知识库不存在。', 404);
      if (knowledgeBase.rebuildIntent) {
        const target = knowledgeBase.rebuildIntent.selection;
        if (target.providerId !== selection.providerId || target.modelId !== selection.modelId)
          throw message('KNOWLEDGE_BASE_REBUILD_PENDING', '知识库正在恢复上一次模型重建，请稍后再切换模型。', 409);
        await finishRebuildIntent(ownerId, kbId);
        return;
      }
      const provider = await db.providers.findOne({ _id: selection.providerId, ownerId });
      const model = provider?.models.find(entry => entry.id === selection.modelId && entry.kind === 'embedding');
      if (!provider || !model) throw message('EMBEDDING_MODEL_MISSING', '请选择当前账号模型服务商中的向量模型。');
      if (await db.documents.countDocuments({ ownerId, knowledgeBaseId: kbId, deleteRequested: { $ne: true }, indexingRunId: { $exists: true } })) throw message('INDEX_ALREADY_RUNNING', '知识库中还有文件正在索引，请完成后再更换模型。', 409);
      const intent = { runId: randomUUID(), selection, fingerprint: computeKnowledgeFingerprint(publicProvider(provider), selection.modelId),
        ...(model.dimensions ? { dimensions: model.dimensions } : {}), createdAt: now() };
      blockRebuild(ownerId, kbId);
      // Persist the recovery plan before touching document tasks. A crash at
      // either subsequent Mongo write resumes the same intent and run UUID.
      const saved = await db.knowledgeBases.updateOne({ _id: kbId, ownerId, fingerprint: knowledgeBase.fingerprint, rebuildIntent: { $exists: false } }, {
        $set: { rebuildIntent: intent, updatedAt: now() },
      });
      if (!saved.matchedCount) throw message('KNOWLEDGE_BASE_CONFLICT', '知识库配置已变化，请稍后重试。', 409);
      await finishRebuildIntent(ownerId, kbId);
    }, true);
  }

  async function initialize(): Promise<void> {
    await mkdir(config.dataDirectory, { recursive: true, mode: 0o700 });
    // At single-process startup no multipart receiver is active. Originals
    // already accepted by Mongo live elsewhere; only abandoned staging request
    // directories matching mkdtemp's exact prefix/suffix shape are disposable.
    const staging = path.join(config.dataDirectory, 'uploads');
    for (const entry of await readdir(staging, { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory() && /^request-[A-Za-z0-9]+$/.test(entry.name))
        await rm(path.join(staging, entry.name), { recursive: true, force: true });
    }
    await initializeIndex(documentsIndex, ['title', 'headings']);
    await initializeIndex(chunksIndex, ['title', 'tableCaption', 'sectionPath', 'text']);
    await recoverRebuildIntents();
    for await (const document of db.documents.find({}).batchSize(100)) {
      if (document.deleteRequested || document.status === 'deleting') { await removeDocumentFiles(document.ownerId, document._id); continue; }
      // A crash may leave an active lease. The scheduler reclaims it only after expiry.
      if (document.indexTask) continue;
      const directory = privateDirectory(document.ownerId, document._id, 'artifacts');
      for (const name of await readdir(directory).catch(() => [] as string[])) {
        const revision = name.match(/^([a-f0-9]{64})\.json$/)?.[1];
        if (revision && revision !== document.revision) await deleteRevision(document.ownerId, document._id, revision);
        if (/^work-[a-f0-9-]{36}$/.test(name) || /^(?:[a-f0-9]{64}|parsed)\.json\.[a-f0-9-]+\.tmp$/.test(name)) await rm(path.join(directory, name), { recursive: true, force: true });
      }
      if (!document.indexingRunId && !activeStages.includes(document.status)) continue;
      const task = scheduler.newTask(document.status === 'ready' && Boolean(document.revision));
      await db.documents.updateOne({ _id: document._id, ownerId: document.ownerId, indexTask: { $exists: false } },
        { $set: { indexTask: task, indexingRunId: task.runId, error: null, updatedAt: now() } });
    }
    schedulerStarted = true;
    scheduler.start();
    maintenanceTimer = setInterval(maintainRebuildIntents, Math.max(1000, config.taskPollMs * 4));
    maintenanceTimer.unref();
  }

  async function shutdown(): Promise<void> {
    closing = true;
    for (const job of previewJobs.values()) job.controller.abort(message('SERVICE_STOPPING', '服务正在停止。', 503));
    await Promise.allSettled([...Array.from(previewJobs.values(), job => job.promise), ...previewMetadataLoads.values()]);
    previewCache.clear();
    previewMetadataCache.clear();
    previewMetadataLoads.clear();
    if (maintenanceTimer) clearInterval(maintenanceTimer);
    await maintenanceDone;
    await Promise.all([...mutationTails.values()]);
    for (const timer of cleanupTimers) clearTimeout(timer);
    cleanupTimers.clear();
    await scheduler.shutdown();
    await parserClient.close();
  }

  return { initialize, parsedDocument, unclassifiedCount, withCategoryMutation, upload, reindex, rebindKnowledgeBase, removeDocument, removeKnowledgeBase, search, fetchEvidence, fetchEvidencePreview, fetchEvidencePdfPreview, scopeDocuments, shutdown };
}
