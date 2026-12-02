import type { KnowledgeChunk, KnowledgeManifest } from './manifest.ts';
import { serializeKnowledgeTable } from './manifest.ts';
import type { EvidencePdfPreview, EvidencePreview, EvidencePreviewBlock } from '../shared/preview.ts';

export const MAX_PREVIEW_CHARACTERS = 80_000;
export const MAX_PREVIEW_BLOCKS = 80;
export const MAX_PDF_PREVIEW_BYTES = 16 * 1024 * 1024;
export const PDF_PREVIEW_RENDERER_VERSION = 'pdf-preview-v2';

export function validPreviewSourceLocations(value: unknown): NonNullable<EvidencePreviewBlock['sourceLocations']> {
  if (!Array.isArray(value)) return [];
  const result: NonNullable<EvidencePreviewBlock['sourceLocations']> = [];
  for (const candidate of value.slice(0, 2000)) {
    if (!candidate || typeof candidate !== 'object') continue;
    const { page, box } = candidate as { page?: unknown; box?: unknown };
    if (typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1 || page > 10000 || !Array.isArray(box) || box.length !== 4 ||
        box.some(number => typeof number !== 'number' || !Number.isFinite(number) || number < 0 || number > 1) ||
        box[2] <= 0 || box[3] <= 0 || box[0] + box[2] > 1.000001 || box[1] + box[3] > 1.000001) continue;
    result.push({ page, box: [box[0], box[1], box[2], box[3]] });
  }
  return result;
}

export function evidencePreviewPageWindow(manifest: KnowledgeManifest, chunk: KnowledgeChunk): { previewPageStart: number; previewPageEnd: number } {
  const first = chunk.pageStart ?? chunk.page ?? 1;
  const last = chunk.pageEnd ?? first;
  return { previewPageStart: Math.max(1, first - 1),
    previewPageEnd: Math.min(manifest.pageCount ?? 10000, Math.min(Math.max(first, last), first + 4) + 1) };
}

function blockCost(block: EvidencePreviewBlock): number {
  return block.text.length + (block.caption?.length ?? 0) +
    (block.notes?.reduce((sum, note) => sum + note.length, 0) ?? 0) +
    (block.rows?.reduce((sum, row) => sum + row.reduce((count, cell) => count + cell.length, 0), 0) ?? 0);
}

/** Select canonical source blocks only; displayed model answers never determine source locations. */
export function buildEvidencePreview(input: {
  manifest: KnowledgeManifest; chunk: KnowledgeChunk;
  mode: 'CHUNK' | 'SECTION' | 'TABLE' | 'FULL_DOCUMENT'; filename: string;
}): EvidencePreview {
  const { manifest, chunk } = input;
  const window = evidencePreviewPageWindow(manifest, chunk);
  const extension = input.filename.split('.').at(-1)?.toLowerCase();
  const format = extension === 'pdf' ? 'pdf' : extension === 'docx' ? 'docx' :
    extension === 'md' || extension === 'markdown' ? 'markdown' : 'text';
  const highlighted = new Set(chunk.blockIds);
  if (input.mode === 'TABLE' || chunk.sourceType === 'TABLE')
    for (const block of manifest.blocks)
      if (block.kind === 'table' && (block.tableId ?? block.id) === (chunk.tableId ?? chunk.blockIds[0])) highlighted.add(block.id);
  if (input.mode === 'SECTION')
    for (const block of manifest.blocks) if (block.sectionId === chunk.sectionId) highlighted.add(block.id);
  if (input.mode === 'FULL_DOCUMENT') for (const block of manifest.blocks) highlighted.add(block.id);
  const blocks = manifest.blocks.map((block, index) => ({ block, index }));
  const hitIndexes = blocks.filter(({ block }) => highlighted.has(block.id)).map(({ index }) => index);
  const nearby = new Set<number>();
  for (const index of hitIndexes) for (let offset = -2; offset <= 2; offset++) nearby.add(index + offset);
  const candidates = blocks.filter(({ block, index }) => highlighted.has(block.id) || nearby.has(index))
    .sort((left, right) => Number(highlighted.has(right.block.id)) - Number(highlighted.has(left.block.id)) || left.index - right.index);
  let remaining = MAX_PREVIEW_CHARACTERS;
  const sourceText = chunk.rawText.slice(0, MAX_PREVIEW_CHARACTERS / 4);
  remaining -= sourceText.length;
  let truncated = sourceText.length !== chunk.rawText.length;
  const selected: Array<{ block: EvidencePreviewBlock; index: number }> = [];
  for (const { block, index } of candidates) {
    if (selected.length >= MAX_PREVIEW_BLOCKS || remaining <= 0) { truncated = true; continue; }
    const locations = validPreviewSourceLocations('sourceLocations' in block ? block.sourceLocations : undefined)
      .filter(location => location.page >= window.previewPageStart && location.page <= window.previewPageEnd &&
        (manifest.pageCount == null || location.page <= manifest.pageCount));
    const preview: EvidencePreviewBlock = { id: block.id, kind: block.kind, text: block.text,
      ...(block.rows && { rows: block.rows.map(row => [...row]) }),
      ...(block.headerRows != null && { headerRows: block.headerRows }),
      ...(block.caption && { caption: block.caption }),
      ...(block.notes?.length && { notes: [...block.notes] }),
      ...((block.pageStart ?? block.page) != null && { pageStart: block.pageStart ?? block.page }),
      ...((block.pageEnd ?? block.page) != null && { pageEnd: block.pageEnd ?? block.page }),
      ...(locations.length && { sourceLocations: locations }),
      highlight: highlighted.has(block.id) };
    const cost = blockCost(preview);
    if (cost > remaining) {
      truncated = true;
      if (!preview.highlight) continue;
      // A large source table is shown as exact canonical text rather than a
      // partial row matrix that could accidentally claim complete coverage.
      delete preview.rows; delete preview.headerRows; delete preview.caption; delete preview.notes;
      preview.text = (block.kind === 'table' ? serializeKnowledgeTable(block) : block.text).slice(0, remaining);
    }
    remaining -= blockCost(preview);
    selected.push({ block: preview, index });
  }
  const pageStart = chunk.pageStart ?? chunk.page ?? selected.find(({ block }) => block.highlight)?.block.pageStart;
  const pageEnd = chunk.pageEnd ?? chunk.page ?? pageStart;
  return { documentId: manifest.documentId, revision: manifest.retrievalRevision, filename: input.filename,
    title: manifest.title, format, ...(pageStart != null && { pageStart }), ...(pageEnd != null && { pageEnd }),
    ...(manifest.pageCount != null && { pageCount: manifest.pageCount }),
    ...(format === 'pdf' && evidencePreviewPageWindow(manifest, chunk)),
    blocks: selected.sort((left, right) => left.index - right.index).map(({ block }) => block), sourceText, truncated };
}

/** Validate the internal renderer response before storing or returning any UI image. */
export function validateEvidencePdfPreview(value: unknown, page: number): EvidencePdfPreview {
  if (!value || typeof value !== 'object') throw new Error('PREVIEW_RESPONSE_INVALID');
  const result = value as EvidencePdfPreview;
  if (result.version !== 1 || result.page !== page || !Number.isSafeInteger(result.width) || !Number.isSafeInteger(result.height) ||
      result.width < 1 || result.width > 1600 || result.height < 1 || result.width * result.height > 4_000_000 ||
      typeof result.imageBase64 !== 'string' || result.imageBase64.length > MAX_PDF_PREVIEW_BYTES ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(result.imageBase64) || !Array.isArray(result.regions) || result.regions.length > 5000 ||
      (result.warning !== undefined && (typeof result.warning !== 'string' || result.warning.length > 1000))) throw new Error('PREVIEW_RESPONSE_INVALID');
  const png = Buffer.from(result.imageBase64, 'base64');
  if (png.length < 45 || png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || png.subarray(12, 16).toString() !== 'IHDR' ||
      png.subarray(-8, -4).toString() !== 'IEND' ||
      png.readUInt32BE(16) !== result.width || png.readUInt32BE(20) !== result.height) throw new Error('PREVIEW_RESPONSE_INVALID');
  let textLength = 0;
  for (const region of result.regions) {
    if (!region || !['table', 'text'].includes(region.kind) || typeof region.text !== 'string' ||
        !Array.isArray(region.box) || region.box.length !== 4 || region.box.some(number => !Number.isFinite(number) || number < 0 || number > 1) ||
        region.box[2] <= 0 || region.box[3] <= 0 || region.box[0] + region.box[2] > 1.000001 || region.box[1] + region.box[3] > 1.000001)
      throw new Error('PREVIEW_RESPONSE_INVALID');
    textLength += region.text.length;
  }
  if (textLength > 1_000_000 || Buffer.byteLength(JSON.stringify(result)) > MAX_PDF_PREVIEW_BYTES) throw new Error('PREVIEW_RESPONSE_INVALID');
  return { version: 1, page: result.page, width: result.width, height: result.height, imageBase64: result.imageBase64,
    regions: result.regions.map(({ kind, text, box }) => ({ kind, text, box })), ...(result.warning && { warning: result.warning }) };
}
