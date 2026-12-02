/** Adapted independently from RateChat Plus / LibreChat; MIT license in LICENSE.upstream. */
import { createHash } from 'node:crypto';
import { RecursiveCharacterTextSplitter } from '@langchain/textsplitters';

export type KnowledgeSourceType = 'TEXT' | 'TABLE';

export type KnowledgeSourceLocation = {
  start?: number;
  end?: number;
  pageStart?: number;
  pageEnd?: number;
};

export type KnowledgeBlock = {
  id: string;
  text: string;
  kind: 'heading' | 'paragraph' | 'code' | 'list' | 'table';
  order?: number;
  sectionId: string;
  sectionPath: string[];
  headingLevel?: number;
  page?: number;
  pageStart?: number;
  pageEnd?: number;
  start: number;
  end: number;
  sourceLocation?: KnowledgeSourceLocation;
  /** Physical-page geometry, top-left origin and normalized to the page size. */
  sourceLocations?: Array<{ page: number; box: [number, number, number, number] }>;
  tableId?: string;
  caption?: string;
  rows?: string[][];
  headerRows?: number;
  notes?: string[];
};

export type KnowledgeSection = {
  id: string;
  headingPath: string[];
  blockIds: string[];
  parentSectionId?: string | null;
  ancestorSectionIds?: string[];
  headingLevel?: number;
  startOrder?: number;
  endOrder?: number;
  pageStart?: number;
  pageEnd?: number;
};

/** New parsers fill every V1 field; optionals keep persisted pre-V1 artifacts readable. */
export type ParsedDocument = {
  title: string;
  text: string;
  fullText?: string;
  sourceHash: string;
  parserName?: string;
  parserVersion: string;
  pageCount?: number;
  parserCapabilities?: {
    headings: boolean;
    lists: boolean;
    code: boolean;
    physicalPages: boolean;
    tableStructure: boolean;
    ocrUsed?: boolean;
    ocrPageCount?: number;
    nativeTextPageCount?: number;
  };
  capabilities: string[];
  limitations: string[];
  blocks: KnowledgeBlock[];
  sections?: KnowledgeSection[];
};

/** Compatibility name used by the existing Knowledge ingestion API. */
export type ParsedKnowledge = ParsedDocument;

export type KnowledgeChunk = {
  id: string;
  chunkIndex: number;
  rawText: string;
  embeddingText: string;
  sourceType?: KnowledgeSourceType;
  sectionId: string;
  sectionPath: string[];
  headingPath?: string[];
  page?: number;
  pageStart?: number;
  pageEnd?: number;
  tableId?: string;
  tableCaption?: string;
  rowStart?: number;
  rowEnd?: number;
  blockIds: string[];
};

export type KnowledgeManifest = ParsedKnowledge & {
  tenantId: string;
  knowledgeBaseId: string;
  documentId: string;
  retrievalRevision: string;
  chunkingVersion: string;
  chunkSize: number;
  chunkOverlap: number;
  chunks: KnowledgeChunk[];
};

export const CHUNKING_VERSION = 'document-intelligence-v1-hierarchy';
export const TABLE_CHUNK_TARGET = 2500;
export const digestKnowledge = (value: string | Buffer): string =>
  createHash('sha256').update(value).digest('hex');

function pageRange(blocks: KnowledgeBlock[]): { pageStart?: number; pageEnd?: number } {
  const starts = blocks
    .map((block) => block.pageStart ?? block.page)
    .filter((page): page is number => page != null);
  const ends = blocks
    .map((block) => block.pageEnd ?? block.page)
    .filter((page): page is number => page != null);
  return {
    ...(starts.length && { pageStart: Math.min(...starts) }),
    ...(ends.length && { pageEnd: Math.max(...ends) }),
  };
}

export function serializeKnowledgeTable(block: KnowledgeBlock): string {
  if (block.kind !== 'table' || !block.rows?.length) return block.text;
  const lines: string[] = [];
  if (block.caption?.trim()) lines.push(block.caption.trim());
  lines.push(...block.rows.map((row) => row.join(' | ')));
  if (block.notes?.length) lines.push(...block.notes.filter(Boolean));
  return lines.join('\n');
}

/** Reconstruct ancestry from source heading levels, including documents that skip H1–H4. */
export function buildKnowledgeSections(blocks: KnowledgeBlock[]): KnowledgeSection[] {
  const sections = new Map<string, KnowledgeSection>();
  const ancestors: KnowledgeSection[] = [];
  for (const [index, block] of blocks.entries()) {
    const order = block.order ?? index;
    const headingLevel = block.headingLevel ?? block.sectionPath.length;
    if (!sections.has(block.sectionId)) {
      while (ancestors.length && (ancestors.at(-1)?.headingLevel ?? 0) >= headingLevel)
        ancestors.pop();
    }
    const current: KnowledgeSection = sections.get(block.sectionId) ?? {
      id: block.sectionId,
      headingPath: [...block.sectionPath],
      blockIds: [],
      parentSectionId: ancestors.at(-1)?.id ?? null,
      ancestorSectionIds: ancestors.map((section) => section.id),
      headingLevel,
      startOrder: order,
      endOrder: order,
    };
    if (!sections.has(block.sectionId) && headingLevel > 0) ancestors.push(current);
    current.blockIds.push(block.id);
    current.endOrder = order;
    const range = pageRange([block]);
    if (range.pageStart != null)
      current.pageStart = Math.min(current.pageStart ?? range.pageStart, range.pageStart);
    if (range.pageEnd != null)
      current.pageEnd = Math.max(current.pageEnd ?? range.pageEnd, range.pageEnd);
    sections.set(block.sectionId, current);
    for (const ancestor of ancestors) {
      ancestor.endOrder = order;
      if (range.pageStart != null)
        ancestor.pageStart = Math.min(ancestor.pageStart ?? range.pageStart, range.pageStart);
      if (range.pageEnd != null)
        ancestor.pageEnd = Math.max(ancestor.pageEnd ?? range.pageEnd, range.pageEnd);
    }
  }
  return [...sections.values()];
}

export async function createKnowledgeManifest(
  parsed: ParsedKnowledge,
  input: {
    tenantId: string;
    knowledgeBaseId: string;
    documentId: string;
    chunkSize: number;
    chunkOverlap: number;
    revisionSeed?: string;
  },
): Promise<KnowledgeManifest> {
  const { chunkSize, chunkOverlap, revisionSeed, ...identity } = input;
  if (
    !input.tenantId ||
    !input.knowledgeBaseId ||
    !input.documentId ||
    !Number.isInteger(chunkSize) ||
    chunkSize < 1 ||
    chunkSize > 10000 ||
    !Number.isInteger(chunkOverlap) ||
    chunkOverlap < 0 ||
    chunkOverlap >= chunkSize
  ) {
    throw new Error('KNOWLEDGE_MANIFEST_INVALID_CONFIGURATION');
  }
  const retrievalRevision = digestKnowledge(
    JSON.stringify({
      source: parsed.sourceHash,
      parser: parsed.parserVersion,
      content: digestKnowledge(JSON.stringify(parsed.blocks)),
      chunking: CHUNKING_VERSION,
      chunkSize,
      chunkOverlap,
      ...(revisionSeed && { revisionSeed }),
    }),
  );
  const splitter = new RecursiveCharacterTextSplitter({
    chunkSize,
    chunkOverlap,
    separators: ['\n\n', '\n', '。', '！', '？', '. ', '; ', ' ', ''],
  });
  const chunks: KnowledgeChunk[] = [];
  const emit = (
    rawText: string,
    blocks: KnowledgeBlock[],
    metadata: Partial<KnowledgeChunk> = {},
  ) => {
    if (!rawText.trim()) return;
    if (chunks.length >= 10000) throw new Error('KNOWLEDGE_CHUNK_LIMIT_EXCEEDED');
    const block = blocks[0];
    const chunkIndex = chunks.length;
    const range = pageRange(blocks);
    const sourceType: KnowledgeSourceType = block.kind === 'table' ? 'TABLE' : 'TEXT';
    chunks.push({
      id: digestKnowledge(
        JSON.stringify([
          input.tenantId,
          input.knowledgeBaseId,
          input.documentId,
          retrievalRevision,
          chunkIndex,
        ]),
      ),
      chunkIndex,
      rawText,
      embeddingText: [parsed.title, ...block.sectionPath, metadata.tableCaption, rawText]
        .filter(Boolean)
        .join('\n'),
      sourceType,
      sectionId: block.sectionId,
      sectionPath: [...block.sectionPath],
      headingPath: [...block.sectionPath],
      ...(range.pageStart != null && {
        page: range.pageStart,
        pageStart: range.pageStart,
      }),
      ...(range.pageEnd != null && { pageEnd: range.pageEnd }),
      blockIds: blocks.map(({ id }) => id),
      ...metadata,
    });
  };

  const emitTable = (block: KnowledgeBlock) => {
    const rows = block.rows ?? [];
    if (!rows.length) {
      emit(block.text, [block], {
        sourceType: 'TABLE',
        tableId: block.tableId ?? block.id,
        tableCaption: block.caption,
      });
      return;
    }
    const headerRows = Math.max(0, Math.min(block.headerRows ?? 0, rows.length));
    const headers = rows.slice(0, headerRows);
    const dataRows = rows.slice(headerRows);
    const prefix = [block.caption?.trim(), ...headers.map((row) => row.join(' | '))].filter(
      (value): value is string => Boolean(value),
    );
    const notes = (block.notes ?? []).filter(Boolean);
    if (serializeKnowledgeTable(block).length <= TABLE_CHUNK_TARGET || !dataRows.length) {
      emit(serializeKnowledgeTable(block), [block], {
        sourceType: 'TABLE',
        tableId: block.tableId ?? block.id,
        tableCaption: block.caption,
        rowStart: 0,
        rowEnd: Math.max(0, dataRows.length - 1),
      });
      return;
    }
    let group: string[] = [];
    let rowStart = 0;
    const flushRows = (includeNotes = false) => {
      if (!group.length) return;
      const rowEnd = rowStart + group.length - 1;
      emit([...prefix, ...group, ...(includeNotes ? notes : [])].join('\n'), [block], {
        sourceType: 'TABLE',
        tableId: block.tableId ?? block.id,
        tableCaption: block.caption,
        rowStart,
        rowEnd,
      });
      rowStart = rowEnd + 1;
      group = [];
    };
    for (const row of dataRows) {
      const line = row.join(' | ');
      if (group.length && [...prefix, ...group, line].join('\n').length > TABLE_CHUNK_TARGET)
        flushRows();
      group.push(line);
    }
    flushRows(true);
  };

  const emitSectionText = async (blocks: KnowledgeBlock[]) => {
    const headings = blocks.filter((block) => block.kind === 'heading');
    const content = blocks.filter((block) => block.kind !== 'heading' && block.kind !== 'table');
    if (!content.length) return;
    const headingText = headings.map((block) => block.text).join('\n');
    const body = content.map((block) => block.text).join('\n\n');
    const complete = [headingText, body].filter(Boolean).join('\n\n');
    if (complete.length <= chunkSize) {
      emit(complete, [...headings, ...content]);
      return;
    }
    if (Math.ceil(body.length / (chunkSize - chunkOverlap)) > 10000)
      throw new Error('KNOWLEDGE_CHUNK_LIMIT_EXCEEDED');
    for (const text of await splitter.splitText(body)) {
      emit([headingText, text].filter(Boolean).join('\n\n'), [...headings, ...content]);
    }
  };

  const sections = new Map<string, KnowledgeBlock[]>();
  for (const block of parsed.blocks) {
    if (!block.text.trim() && !(block.kind === 'table' && block.rows?.length)) continue;
    const section = sections.get(block.sectionId) ?? [];
    section.push(block);
    sections.set(block.sectionId, section);
  }
  for (const sectionBlocks of sections.values()) {
    let textRun: KnowledgeBlock[] = [];
    const flushText = async () => {
      await emitSectionText(textRun);
      textRun = [];
    };
    for (const block of sectionBlocks) {
      if (block.kind === 'table') {
        await flushText();
        emitTable(block);
      } else {
        textRun.push(block);
      }
    }
    await flushText();
  }
  if (!chunks.length) throw new Error('DOCUMENT_EMPTY');
  return {
    ...parsed,
    fullText: parsed.fullText ?? parsed.text,
    sections: buildKnowledgeSections(parsed.blocks),
    ...identity,
    chunkSize,
    chunkOverlap,
    retrievalRevision,
    chunkingVersion: CHUNKING_VERSION,
    chunks,
  };
}
