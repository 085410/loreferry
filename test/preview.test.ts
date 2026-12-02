import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { buildEvidencePreview, evidencePreviewPageWindow, MAX_PREVIEW_BLOCKS, MAX_PREVIEW_CHARACTERS, validPreviewSourceLocations, validateEvidencePdfPreview } from '../src/core/preview.ts';
import { createKnowledgeManifest, serializeKnowledgeTable } from '../src/core/manifest.ts';
import type { KnowledgeBlock, KnowledgeManifest } from '../src/core/manifest.ts';
import type { EvidencePdfPreview } from '../src/shared/preview.ts';

async function fixture(): Promise<KnowledgeManifest> {
  const blocks: KnowledgeBlock[] = [
    { id: 'before', kind: 'paragraph', text: 'Before source context.', sectionId: 'section', sectionPath: ['Monitoring'], pageStart: 2, pageEnd: 2, start: 0, end: 20 },
    { id: 'table', tableId: 'source-table', kind: 'table', text: '', caption: 'Original monitoring table', sectionId: 'section', sectionPath: ['Monitoring'], pageStart: 3, pageEnd: 3, start: 21, end: 100,
      rows: [['Pollutant', 'Annual', 'Unit'], ['PM2.5', '25', 'μg/m³']], headerRows: 1 },
    { id: 'after', kind: 'paragraph', text: 'After source context.', sectionId: 'other', sectionPath: ['Other'], pageStart: 4, pageEnd: 4, start: 101, end: 130 },
  ];
  blocks[1].text = serializeKnowledgeTable(blocks[1]);
  return createKnowledgeManifest({ title: 'source.pdf', text: blocks.map(block => block.text).join('\n\n'), blocks,
    pageCount: 500, sourceHash: 'fixture', parserVersion: 'fixture', capabilities: ['tables', 'physicalPages'], limitations: [] },
  { tenantId: 'owner', knowledgeBaseId: 'kb', documentId: 'doc', chunkSize: 1000, chunkOverlap: 100 });
}

test('UI preview uses original blocks and table cells while keeping generated answers out of its source', async () => {
  const manifest = await fixture();
  const chunk = manifest.chunks.find(item => item.sourceType === 'TABLE')!;
  const before = JSON.stringify(manifest);
  const preview = buildEvidencePreview({ manifest, chunk, mode: 'TABLE', filename: 'source.pdf' });
  assert.equal(preview.sourceText, chunk.rawText);
  assert.deepEqual(preview.blocks.map(block => block.id), ['before', 'table', 'after']);
  assert.deepEqual(preview.blocks.filter(block => block.highlight).map(block => block.id), ['table']);
  assert.deepEqual(preview.blocks[1].rows, manifest.blocks[1].rows);
  assert.equal(preview.pageStart, 3);
  assert.deepEqual([preview.previewPageStart, preview.previewPageEnd], [2, 4]);
  assert.equal(JSON.stringify(manifest), before);
  assert.ok(!JSON.stringify(preview).includes('检索注解'));
  for (const [filename, format] of [['x.docx', 'docx'], ['x.md', 'markdown'], ['x.markdown', 'markdown'], ['x.txt', 'text']] as const)
    assert.equal(buildEvidencePreview({ manifest, chunk, mode: 'CHUNK', filename }).format, format);
});

test('table notes remain canonical, bounded and independently copied for image rendering', async () => {
  const manifest = await fixture();
  manifest.blocks[1].notes = ['注：本表采用原始计量单位。'];
  manifest.blocks[1].text = serializeKnowledgeTable(manifest.blocks[1]);
  const chunk = manifest.chunks.find(item => item.sourceType === 'TABLE')!;
  const preview = buildEvidencePreview({ manifest, chunk, mode: 'TABLE', filename: 'source.pdf' });
  const table = preview.blocks.find(block => block.highlight)!;
  assert.deepEqual(table.notes, ['注：本表采用原始计量单位。']);
  table.notes!.push('UI-only change');
  assert.equal(manifest.blocks[1].notes.length, 1);
});

test('large previews bound source characters and preserve highlighted source before nearby context', async () => {
  const manifest = await fixture();
  const chunk = manifest.chunks.find(item => item.sourceType === 'TABLE')!;
  const table = manifest.blocks[1];
  table.rows = [['Item', 'Value'], ...Array.from({ length: 1500 }, (_, index) => [`Original source ${index}`, 'x'.repeat(80)])];
  table.text = serializeKnowledgeTable(table);
  manifest.blocks[0].text = 'context'.repeat(20000);
  const preview = buildEvidencePreview({ manifest, chunk, mode: 'TABLE', filename: 'source.pdf' });
  assert.equal(preview.truncated, true);
  assert.ok(preview.blocks.some(block => block.highlight));
  const characters = preview.sourceText.length + preview.blocks.reduce((sum, block) => sum + block.text.length + (block.caption?.length ?? 0) +
    (block.notes?.reduce((count, note) => count + note.length, 0) ?? 0) +
    (block.rows?.flat().reduce((count, value) => count + value.length, 0) ?? 0), 0);
  assert.ok(characters <= MAX_PREVIEW_CHARACTERS);
  assert.ok(preview.blocks.length <= MAX_PREVIEW_BLOCKS);
  const many = { ...manifest, blocks: Array.from({ length: 100 }, (_, index) => ({ ...manifest.blocks[2], id: `p-${index}` })) };
  const entire = buildEvidencePreview({ manifest: many, chunk, mode: 'FULL_DOCUMENT', filename: 'source.txt' });
  assert.equal(entire.blocks.length, MAX_PREVIEW_BLOCKS);
  assert.equal(entire.truncated, true);
});

test('PDF preview page windows cannot be expanded to an entire long source', async () => {
  const manifest = await fixture();
  const chunk = manifest.chunks[0];
  assert.deepEqual(evidencePreviewPageWindow(manifest, { ...chunk, pageStart: 50, pageEnd: 500 }), { previewPageStart: 49, previewPageEnd: 55 });
  assert.deepEqual(evidencePreviewPageWindow(manifest, { ...chunk, pageStart: 1, pageEnd: 1 }), { previewPageStart: 1, previewPageEnd: 2 });
});

test('only trusted finite page coordinates are copied into UI preview DTOs', async () => {
  const locations = [{ page: 3, box: [0.1, 0.2, 0.3, 0.4] }, { page: -1, box: [0, 0, 1, 1] },
    { page: 3, box: [0.8, 0, 0.5, 1] }, { page: 3, box: [NaN, 0, 1, 1] }, { page: 3, box: [0, 0, 0, 1] },
    { page: 2.5, box: [0, 0, 1, 1] }];
  assert.deepEqual(validPreviewSourceLocations(locations), [{ page: 3, box: [0.1, 0.2, 0.3, 0.4] }]);
  const manifest = await fixture();
  Object.assign(manifest.blocks[1], { sourceLocations: locations });
  const chunk = manifest.chunks.find(item => item.sourceType === 'TABLE')!;
  const preview = buildEvidencePreview({ manifest, chunk, mode: 'TABLE', filename: 'source.pdf' });
  assert.deepEqual(preview.blocks.find(block => block.highlight)?.sourceLocations, [{ page: 3, box: [0.1, 0.2, 0.3, 0.4] }]);
});

test('renderer responses require a bounded PNG and normalized finite source rectangles', async () => {
  const bytes = await readFile(new URL('../client/public/favicon-32x32.png', import.meta.url));
  const response: EvidencePdfPreview = { version: 1, page: 3, width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20),
    imageBase64: bytes.toString('base64'), regions: [{ kind: 'table', text: 'Original cells', box: [0.1, 0.2, 0.4, 0.5] }] };
  assert.deepEqual(validateEvidencePdfPreview(response, 3), response);
  for (const patch of [{ page: 2 }, { width: 1700 }, { height: 4_000_000 }, { imageBase64: 'data:image/png;base64,AAAA' },
    { regions: [{ kind: 'text', text: 'invalid', box: [0.9, 0, 0.3, 1] }] },
    { regions: [{ kind: 'text', text: 'invalid', box: [NaN, 0, 1, 1] }] }])
    assert.throws(() => validateEvidencePdfPreview({ ...response, ...patch }, 3), /PREVIEW_RESPONSE_INVALID/);
});
