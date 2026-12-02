/** Adapted independently from RateChat Plus / LibreChat; MIT license in LICENSE.upstream. */
import path from 'node:path';
import { createRequire } from 'node:module';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';

const require = createRequire(import.meta.url);
import { load } from 'cheerio';
import { convertToHtml } from 'mammoth';
import type { TextItem } from 'pdfjs-dist/types/src/display/api.js';
import type { KnowledgeBlock, ParsedDocument, ParsedKnowledge } from './manifest.ts';
import {
  digestKnowledge,
  buildKnowledgeSections,
  serializeKnowledgeTable,
} from './manifest.ts';
import { assertSafeZipSize } from './zipSafety.ts';
import { assessPdfPage } from './pdfQuality.ts';

export const AUTO_PDF_ROUTING_VERSION = 'auto-pdf-v2-zh-en';

export type DocumentParserInput = { buffer: Buffer; filename: string };

export type DocumentParserAdapter = {
  parse(input: DocumentParserInput): Promise<ParsedDocument>;
};

export type DocumentParserDependencies = {
  /** Optional private RAG service adapter backed by Docling. */
  parseStructuredPdf?: (input: DocumentParserInput) => Promise<ParsedDocument>;
  onStructuredFallback?: (error: unknown) => void;
  onFastPdfEvent?: (event: string, details: Record<string, string | number>) => void;
  signal?: AbortSignal;
  /** Same safety ceiling as the private parser; useful for constrained deployments. */
  maxPdfPages?: number;
};

export class FastPdfError extends Error {
  readonly code: string;
  readonly exceptionType: string;
  constructor(code: string, exceptionType: string) {
    super(code);
    this.code = code;
    this.exceptionType = exceptionType;
    this.name = 'FastPdfError';
  }
}

export type DocumentParserPolicy = {
  mode: 'NATIVE' | 'ENHANCED';
  enhancedSupported: boolean;
};

const STRUCTURED_PARSER_FALLBACK_CODES = new Set([
  'DOCLING_MODEL_INIT_FAILED',
  'DOCLING_MODEL_PREPARE_FAILED',
  'DOCLING_MODEL_UNAVAILABLE',
  'DOCLING_MODELS_NOT_READY',
  'DOCLING_NOT_AVAILABLE',
  'DOCLING_PARSE_FAILED',
  'DOCLING_TABLE_STRUCTURE_FAILED',
  'DOCLING_UNKNOWN_FAILED',
  'DOCLING_WORKER_FAILED',
  'OCR_EMPTY_RESULT',
  'OCR_FAILED',
  'OCR_MODELS_NOT_READY',
  'OCR_UNAVAILABLE',
  'INVALID_RAG_RESPONSE',
  'PDF_STRUCTURED_PARSE_INVALID',
  'STRUCTURED_PARSER_UNAVAILABLE',
]);

function structuredParserErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const candidate = error as { code?: unknown; message?: unknown };
  if (typeof candidate.code === 'string' && /^[A-Z0-9_]{1,120}$/.test(candidate.code)) {
    return candidate.code;
  }
  return typeof candidate.message === 'string' && /^[A-Z0-9_]{1,120}$/.test(candidate.message)
    ? candidate.message
    : undefined;
}

/** Legacy capability classifier. Automatic PDF routing never bypasses a quality decision. */
export function isStructuredParserFallbackError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as {
    httpStatus?: unknown;
    status?: unknown;
    response?: { status?: unknown };
  };
  if (
    [candidate.httpStatus, candidate.status, candidate.response?.status].some(
      (status) => status === 401 || status === 403,
    )
  )
    return false;
  const code = structuredParserErrorCode(error);
  return code !== undefined && STRUCTURED_PARSER_FALLBACK_CODES.has(code);
}

/**
 * Small format-capability registry. Product scope is deliberately absent:
 * ownership and authorization must never select a parser. Future formats can
 * opt into enhanced parsing here without changing KnowledgeBase semantics.
 */
const ENHANCED_PARSER_FORMATS = new Set(['.pdf']);

export function resolveDocumentParserPolicy(input: {
  filename: string;
  enhancedParsing: boolean;
}): DocumentParserPolicy {
  const enhancedSupported = ENHANCED_PARSER_FORMATS.has(path.extname(input.filename).toLowerCase());
  return {
    enhancedSupported,
    mode: input.enhancedParsing && enhancedSupported ? 'ENHANCED' : 'NATIVE',
  };
}

function completeParsed(
  input: DocumentParserInput,
  parsed: Omit<ParsedKnowledge, 'sourceHash'> & { sourceHash?: string },
): ParsedKnowledge {
  const text = parsed.fullText ?? parsed.text;
  if (!text.trim()) throw new Error('DOCUMENT_EMPTY');
  if (text.includes('\0')) throw new Error('DOCUMENT_NUL_TEXT');
  if (text.length > 5_000_000) throw new Error('DOCUMENT_TEXT_TOO_LARGE');
  return {
    ...parsed,
    title: input.filename,
    text,
    fullText: text,
    sourceHash: digestKnowledge(input.buffer),
    sections: buildKnowledgeSections(parsed.blocks),
  };
}

function createBlockCollector() {
  const blocks: KnowledgeBlock[] = [];
  let text = '';
  let sectionPath: string[] = [];
  const headings: Array<{ text: string; level: number }> = [];
  let sectionId = 'section-0';
  const add = (
    value: string,
    kind: KnowledgeBlock['kind'],
    extra: Partial<KnowledgeBlock> = {},
  ) => {
    if (!value.trim()) return;
    const start = text.length;
    text += value + '\n\n';
    blocks.push({
      id: `block-${blocks.length}`,
      text: value,
      kind,
      order: blocks.length,
      sectionId,
      sectionPath: [...sectionPath],
      start,
      end: start + value.length,
      sourceLocation: { start, end: start + value.length },
      ...extra,
    });
  };
  const heading = (
    value: string,
    depth: number,
    sourceLocation?: KnowledgeBlock['sourceLocation'],
  ) => {
    while (headings.length && headings[headings.length - 1].level >= depth) headings.pop();
    headings.push({ text: value, level: depth });
    sectionPath = headings.map((heading) => heading.text);
    sectionId = `section-${blocks.length + 1}`;
    add(value, 'heading', { headingLevel: depth, sourceLocation });
  };
  return { blocks, add, heading, getText: () => text };
}

async function parseMarkdown(input: DocumentParserInput): Promise<ParsedKnowledge> {
  const [{ fromMarkdown }, { toString }, { gfm }, { gfmFromMarkdown }] = await Promise.all([
    import('mdast-util-from-markdown'),
    import('mdast-util-to-string'),
    import('micromark-extension-gfm'),
    import('mdast-util-gfm'),
  ]);
  const source = new TextDecoder('utf-8', { fatal: true }).decode(input.buffer);
  const tree = fromMarkdown(source, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
  const collector = createBlockCollector();
  for (const node of tree.children) {
    const sourceStart = node.position?.start.offset;
    const sourceEnd = node.position?.end.offset;
    const raw = source.slice(sourceStart, sourceEnd);
    const sourceLocation = {
      ...(sourceStart != null && { start: sourceStart }),
      ...(sourceEnd != null && { end: sourceEnd }),
    };
    if (node.type === 'heading') {
      collector.heading(toString(node), node.depth, sourceLocation);
    } else if (node.type === 'table') {
      const rows = node.children.map((row) => row.children.map((cell) => toString(cell)));
      const tableId = `table-${collector.blocks.length}`;
      const tableBlock: KnowledgeBlock = {
        id: tableId,
        text: '',
        kind: 'table',
        sectionId: '',
        sectionPath: [],
        start: 0,
        end: 0,
        rows,
        headerRows: rows.length ? 1 : 0,
      };
      collector.add(serializeKnowledgeTable(tableBlock), 'table', {
        rows,
        headerRows: rows.length ? 1 : 0,
        tableId,
        sourceLocation,
      });
    } else {
      let kind: KnowledgeBlock['kind'] = 'paragraph';
      if (node.type === 'code' || node.type === 'list') kind = node.type;
      collector.add(raw, kind, { sourceLocation });
    }
  }
  return completeParsed(input, {
    title: input.filename,
    text: collector.getText(),
    parserName: 'mdast',
    parserVersion: 'mdast-2-document-intelligence-v1',
    parserCapabilities: {
      headings: true,
      lists: true,
      code: true,
      physicalPages: false,
      tableStructure: true,
    },
    capabilities: ['paragraphs', 'headings', 'lists', 'code', 'tables'],
    limitations: [],
    blocks: collector.blocks,
  });
}

async function parseDocx(input: DocumentParserInput): Promise<ParsedKnowledge> {
  await assertSafeZipSize(input.buffer, { name: input.filename });
  const result = await convertToHtml({ buffer: input.buffer });
  const $ = load(result.value);
  const collector = createBlockCollector();
  $('body')
    .children()
    .each((_index, element) => {
      const tag = element.tagName;
      const value = $(element).text();
      if (/^h[1-6]$/.test(tag)) {
        collector.heading(value, Number(tag[1]));
      } else if (tag === 'table') {
        const rows = $(element)
          .find('tr')
          .toArray()
          .map((row) =>
            $(row)
              .children('th,td')
              .toArray()
              .map((cell) => $(cell).text()),
          );
        // Mammoth emits Word table cells as <td>; V1 retains the conventional
        // first row as the repeated retrieval header without altering cell text.
        const headerRows = rows.length ? 1 : 0;
        const tableId = `table-${collector.blocks.length}`;
        const block: KnowledgeBlock = {
          id: tableId,
          text: '',
          kind: 'table',
          sectionId: '',
          sectionPath: [],
          start: 0,
          end: 0,
          rows,
          headerRows,
        };
        collector.add(serializeKnowledgeTable(block), 'table', { rows, headerRows, tableId });
      } else {
        collector.add(value, tag === 'ul' || tag === 'ol' ? 'list' : 'paragraph');
      }
    });
  return completeParsed(input, {
    title: input.filename,
    text: collector.getText(),
    parserName: 'mammoth',
    parserVersion: 'mammoth-html-document-intelligence-v1',
    parserCapabilities: {
      headings: true,
      lists: true,
      code: false,
      physicalPages: false,
      tableStructure: true,
    },
    capabilities: ['paragraphs', 'headings', 'lists', 'tables'],
    limitations: ['NO_DOCX_PAGE_NUMBERS', 'TABLE_MERGES_NOT_PRESERVED'],
    blocks: collector.blocks,
  });
}

function assertParserActive(signal?: AbortSignal) {
  if (signal?.aborted) throw Object.assign(new Error('OPERATION_CANCELLED'), { code: 'OPERATION_CANCELLED' });
}

type NativePdfInspection = {
  parsed?: ParsedKnowledge;
  pageCount: number;
  reasons: string[];
  textRecoveryPages: number[];
};

async function inspectNativePdf(
  input: DocumentParserInput,
  dependencies: DocumentParserDependencies,
): Promise<NativePdfInspection> {
  const onEvent = dependencies.onFastPdfEvent;
  const signal = dependencies.signal;
  assertParserActive(signal);
  onEvent?.('FAST_PDF_PARSE_STARTED', {});
  let opened = false;
  try {
    const { getDocument, OPS } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    assertParserActive(signal);
    const task = getDocument({
      data: new Uint8Array(input.buffer),
      isEvalSupported: false,
      // Inspect image geometry without allowing an oversized image to exhaust
      // the API process. Missing native text still routes to the isolated parser.
      maxImageSize: 16_000_000,
      standardFontDataUrl:
        path.join(path.dirname(require.resolve('pdfjs-dist/package.json')), 'standard_fonts') +
        path.sep,
    });
    const collector = createBlockCollector();
    let pageCount = 0;
    let totalTextLength = 0;
    const reasons = new Set<string>();
    const textRecoveryPages: number[] = [];
    let destroyed: Promise<void> | undefined;
    const destroy = () => destroyed ??= task.destroy();
    const abort = () => { void destroy().catch(() => {}); };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const pdf = await task.promise;
      assertParserActive(signal);
      opened = true;
      pageCount = pdf.numPages;
      if (pageCount > (dependencies.maxPdfPages ?? 500))
        throw new FastPdfError('PDF_TOO_MANY_PAGES', 'ResourceLimit');
      for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
        await yieldToEventLoop();
        assertParserActive(signal);
        const page = await pdf.getPage(pageNumber);
        try {
          const content = await page.getTextContent();
          assertParserActive(signal);
          if (content.items.length > 100_000)
            throw new FastPdfError('PDF_PAGE_COMPLEXITY_LIMIT', 'ResourceLimit');
          const operators = await page.getOperatorList();
          assertParserActive(signal);
          if (operators.fnArray.length > 250_000)
            throw new FastPdfError('PDF_PAGE_COMPLEXITY_LIMIT', 'ResourceLimit');
          const viewport = page.getViewport({ scale: 1, rotation: 0 });
          const textItems = content.items.filter((item): item is TextItem => 'str' in item);
          const assessment = assessPdfPage({
            width: viewport.width, height: viewport.height,
            items: textItems,
            operators, ops: OPS,
          });
          for (const reason of assessment.reasons) reasons.add(reason);
          if (assessment.requiresTextRecovery) textRecoveryPages.push(pageNumber);
          totalTextLength += assessment.text.length;
          if (totalTextLength > 5_000_000)
            throw new FastPdfError('DOCUMENT_TEXT_TOO_LARGE', 'ResourceLimit');
          const paragraphs = assessment.text.split(/\n\s*\n/).filter((paragraph) => paragraph.trim());
          let sourceLocations: KnowledgeBlock['sourceLocations'];
          // This fast parser certifies a single horizontal flow. When it emits
          // exactly one page paragraph, the union of its text item boxes is a
          // reliable source block region. Do not guess paragraph alignment or
          // rotation geometry for less certain cases; preview can locate later.
          if (page.rotate === 0 && paragraphs.length === 1) {
            const rectangles = textItems.filter((item) => item.str.trim()).map((item) => {
              const font = content.styles[item.fontName];
              const height = Math.max(item.height, Math.hypot(item.transform[2], item.transform[3]));
              const ascent = Number.isFinite(font?.ascent) ? Math.min(2, Math.max(0, font.ascent)) : 0.9;
              const descent = Number.isFinite(font?.descent) ? Math.max(-1, Math.min(0, font.descent)) : -0.2;
              const [x, y] = item.transform.slice(4);
              return viewport.convertToViewportRectangle([x - 0.5, y + height * descent - 0.5,
                x + item.width + 0.5, y + height * ascent + 0.5]);
            }).filter((rectangle) => rectangle.every(Number.isFinite));
            if (rectangles.length) {
              const left = Math.max(0, Math.min(...rectangles.map(([x1, _y1, x2]) => Math.min(x1, x2))));
              const top = Math.max(0, Math.min(...rectangles.map(([_x1, y1, _x2, y2]) => Math.min(y1, y2))));
              const right = Math.min(viewport.width, Math.max(...rectangles.map(([x1, _y1, x2]) => Math.max(x1, x2))));
              const bottom = Math.min(viewport.height, Math.max(...rectangles.map(([_x1, y1, _x2, y2]) => Math.max(y1, y2))));
              if (right > left && bottom > top) sourceLocations = [{ page: pageNumber,
                box: [left / viewport.width, top / viewport.height, (right - left) / viewport.width, (bottom - top) / viewport.height] }];
            }
          }
          for (const paragraph of paragraphs) {
            collector.add(paragraph, 'paragraph', {
              page: pageNumber,
              pageStart: pageNumber,
              pageEnd: pageNumber,
              sourceLocation: { pageStart: pageNumber, pageEnd: pageNumber },
              ...(sourceLocations && { sourceLocations }),
            });
          }
        } finally {
          page.cleanup();
        }
      }
    } finally {
      signal?.removeEventListener('abort', abort);
      await destroy();
    }
    assertParserActive(signal);
    if (!collector.getText().trim()) reasons.add('MISSING_NATIVE_TEXT');
    if (reasons.size) return { pageCount, reasons: [...reasons], textRecoveryPages };
    const parsed = completeParsed(input, {
      title: input.filename,
      text: collector.getText(),
      pageCount,
      parserName: 'pdfjs',
      parserVersion: 'pdfjs-auto-layout-v3-source-geometry',
      parserCapabilities: {
        headings: false,
        lists: false,
        code: false,
        physicalPages: true,
        tableStructure: false,
      },
      capabilities: ['paragraphs', 'physicalPages', 'autoPdfRouting'],
      limitations: [
        'PDF_PAGE_TEXT_ONLY',
        'PDF_TABLE_STRUCTURE_NOT_PRESERVED',
      ],
      blocks: collector.blocks,
    });
    onEvent?.('FAST_PDF_PARSE_COMPLETED', {
      pageCount,
      textLength: parsed.text.length,
      blockCount: parsed.blocks.length,
    });
    return { parsed, pageCount, reasons: [], textRecoveryPages };
  } catch (error) {
    assertParserActive(signal);
    if (error instanceof FastPdfError) throw error;
    const type = error instanceof Error ? error.name : 'UnknownError';
    const message = error instanceof Error ? error.message : '';
    let code = opened ? 'FAST_PDF_PARSE_FAILED' : 'FAST_PDF_OPEN_FAILED';
    if (type === 'PasswordException') code = 'FAST_PDF_PASSWORD_PROTECTED';
    else if (type === 'InvalidPDFException' || message === 'DOCUMENT_NUL_TEXT')
      code = 'FAST_PDF_INVALID_CONTENT';
    else if (message === 'DOCUMENT_EMPTY') code = 'FAST_PDF_EMPTY_DOCUMENT';
    else if (message === 'DOCUMENT_TEXT_TOO_LARGE') code = 'DOCUMENT_TEXT_TOO_LARGE';
    // Never expose source text or URLs from parser exception messages.
    const exceptionType = [
      'PasswordException',
      'InvalidPDFException',
      'UnknownErrorException',
      'MissingPDFException',
      'Error',
      'TypeError',
    ].includes(type)
      ? type
      : 'UnknownError';
    onEvent?.('FAST_PDF_PARSE_FAILED', { stableErrorCode: code, errorType: exceptionType });
    throw new FastPdfError(code, exceptionType);
  }
}

async function parseAutomaticPdf(input: DocumentParserInput, dependencies: DocumentParserDependencies) {
  let inspection: NativePdfInspection | undefined;
  let inspectionFailure: string | undefined;
  try {
    inspection = await inspectNativePdf(input, dependencies);
  } catch (error) {
    // Invalid/encrypted input, cancellation and resource ceilings are terminal.
    // Only an inability to extract native text is eligible for structure/OCR.
    if (!(error instanceof FastPdfError) || ![
      'FAST_PDF_OPEN_FAILED', 'FAST_PDF_PARSE_FAILED', 'FAST_PDF_EMPTY_DOCUMENT',
    ].includes(error.code)) throw error;
    inspectionFailure = error.code;
  }
  assertParserActive(dependencies.signal);
  const route = inspection?.parsed ? 'NATIVE' : 'STRUCTURED';
  dependencies.onFastPdfEvent?.('AUTO_PDF_ROUTE_SELECTED', {
    route, reasonCodes: inspectionFailure ?? inspection?.reasons.join(',') ?? '',
    pageCount: inspection?.pageCount ?? 0,
  });
  assertParserActive(dependencies.signal);
  if (inspection?.parsed) return inspection.parsed;
  if (!dependencies.parseStructuredPdf) throw new Error('STRUCTURED_PARSER_UNAVAILABLE');
  // Once the native inspection requires OCR or structure recovery, a model or
  // service failure must remain a failure. Flattened/partial native text is not
  // a successful substitute for the required document content.
  const parsed = await dependencies.parseStructuredPdf(input);
  assertParserActive(dependencies.signal);
  if (
    parsed.parserName !== 'docling' || !Array.isArray(parsed.blocks) || !parsed.blocks.length ||
    parsed.blocks.some((block) => !block.id || !block.text?.trim() || !block.sectionId || !Array.isArray(block.sectionPath))
  ) throw new Error('PDF_STRUCTURED_PARSE_INVALID');
  if (inspection?.pageCount != null && parsed.pageCount !== inspection.pageCount)
    throw new Error('PDF_STRUCTURED_PARSE_INCOMPLETE');
  if (inspection?.textRecoveryPages.some((page) => !parsed.blocks.some((block) =>
    (block.pageStart ?? block.page ?? Infinity) <= page && (block.pageEnd ?? block.pageStart ?? block.page ?? -Infinity) >= page)))
    throw new Error('OCR_EMPTY_RESULT');
  return completeParsed(input, {
    ...parsed,
    capabilities: [...new Set([...parsed.capabilities, 'autoPdfRouting'])],
  });
}

async function parseTxt(input: DocumentParserInput): Promise<ParsedKnowledge> {
  const source = new TextDecoder('utf-8', { fatal: true }).decode(input.buffer);
  const collector = createBlockCollector();
  for (const paragraph of source.split(/\r?\n\s*\r?\n/)) collector.add(paragraph, 'paragraph');
  return completeParsed(input, {
    title: input.filename,
    text: collector.getText(),
    parserName: 'utf8',
    parserVersion: 'utf8-paragraphs-document-intelligence-v1',
    parserCapabilities: {
      headings: false,
      lists: false,
      code: false,
      physicalPages: false,
      tableStructure: false,
    },
    capabilities: ['paragraphs'],
    limitations: [],
    blocks: collector.blocks,
  });
}

export function createDocumentParserAdapter(
  dependencies: DocumentParserDependencies = {},
): DocumentParserAdapter {
  return {
    async parse(input) {
      assertParserActive(dependencies.signal);
      if (input.buffer.length > 15 * 1024 * 1024) throw new Error('DOCUMENT_TOO_LARGE');
      const ext = path.extname(input.filename).toLowerCase();
      if (ext === '.md' || ext === '.markdown') return parseMarkdown(input);
      if (ext === '.docx') return parseDocx(input);
      if (ext === '.pdf') {
        return parseAutomaticPdf(input, dependencies);
      }
      if (ext === '.txt') return parseTxt(input);
      throw new Error('DOCUMENT_TYPE_UNSUPPORTED');
    },
  };
}

/** Knowledge ingestion parses once; both indexes and expansion consume this artifact. */
export async function parseStructuredKnowledge(
  buffer: Buffer,
  filename: string,
  dependencies: DocumentParserDependencies = {},
): Promise<ParsedKnowledge> {
  return createDocumentParserAdapter(dependencies).parse({ buffer, filename });
}
