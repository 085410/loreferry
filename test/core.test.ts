import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import { parseStructuredKnowledge, isStructuredParserFallbackError, FastPdfError } from '../src/core/structured.ts';
import { createKnowledgeManifest, serializeKnowledgeTable } from '../src/core/manifest.ts';
import type { KnowledgeBlock, ParsedDocument } from '../src/core/manifest.ts';
import { resolveTableEvidence } from '../src/core/table.ts';
import { fuseKnowledgeRanks, remainingKnowledgeBudget, selectKnowledgeEvidence } from '../src/core/evidence.ts';
import { deterministicDirectTableRelevanceScore, extractExplicitKnowledgeEntities, explicitKnowledgeEntityMatchesText, resolveExplicitKnowledgeEntityCoverage } from '../src/core/query.ts';
import { assessPdfPage } from '../src/core/pdfQuality.ts';

/** Source-generated fixtures keep routing tests independent of OCR/model services. */
function routingPdf(pages: string[], encrypted = false, imageSize = 1): Buffer {
  const bodyStream = (body: Buffer, attributes = '') => Buffer.concat([
    Buffer.from(`<< /Length ${body.length} ${attributes} >>\nstream\n`), body, Buffer.from('\nendstream'),
  ]);
  const objects = [Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'), Buffer.alloc(0),
    Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'),
    bodyStream(deflateSync(Buffer.from([128])), `/Type /XObject /Subtype /Image /Width ${imageSize} /Height ${imageSize} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode`)];
  const pageIds: number[] = [];
  for (const page of pages) {
    const id = objects.length + 1;
    pageIds.push(id);
    objects.push(Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> /XObject << /Im0 4 0 R >> >> /Contents ${id + 1} 0 R >>`), bodyStream(Buffer.from(page)));
  }
  objects[1] = Buffer.from(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`);
  const encryptId = objects.length + 1;
  if (encrypted) objects.push(Buffer.from('<< /Filter /Standard /V 1 /R 2 /Length 40 /O <0000000000000000000000000000000000000000000000000000000000000000> /U <0000000000000000000000000000000000000000000000000000000000000000> /P -4 >>'));
  const parts = [Buffer.from('%PDF-1.4\n')];
  const offsets = [0];
  let offset = parts[0].length;
  for (const [index, object] of objects.entries()) {
    offsets.push(offset);
    const part = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), object, Buffer.from('\nendobj\n')]);
    parts.push(part); offset += part.length;
  }
  const encryption = encrypted ? ` /Encrypt ${encryptId} 0 R /ID [<01020304><01020304>]` : '';
  return Buffer.concat([...parts, Buffer.from(`xref\n0 ${offsets.length}\n0000000000 65535 f \n${offsets.slice(1).map((value) => `${String(value).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${offsets.length} /Root 1 0 R${encryption} >>\nstartxref\n${offset}\n%%EOF\n`)]);
}
const pdfText = (x: number, y: number, text: string) => `BT /F1 12 Tf ${x} ${y} Td (${text}) Tj ET`;
const simplePdfPage = [pdfText(50, 730, 'Air monitoring report.'), pdfText(50, 706, 'The monthly report contains the monitoring methods.'), pdfText(50, 682, 'Samples are collected once every quarter.')].join('\n');
const imagePdfPage = 'q 612 0 0 792 0 0 cm /Im0 Do Q';
const tablePdfPage = [
  pdfText(50, 730, 'Monitoring limits'),
  ...[650, 620, 590].map((y) => `50 ${y} m 510 ${y} l S`),
  ...[50, 210, 360, 510].map((x) => `${x} 590 m ${x} 650 l S`),
  pdfText(60, 630, 'Pollutant'), pdfText(220, 630, 'Daily'), pdfText(370, 630, 'Annual'),
  pdfText(60, 600, 'PM2.5'), pdfText(220, 600, '75'), pdfText(370, 600, '35'),
].join('\n');

function structuredPdfFixture(pageCount: number, includedPages = Array.from({ length: pageCount }, (_, index) => index + 1)): ParsedDocument {
  return { title: 'fixture.pdf', text: 'PM2.5 | 75 | 35', sourceHash: '', parserName: 'docling', parserVersion: 'fixture',
    pageCount, capabilities: ['tables', 'physicalPages'], limitations: [],
    blocks: includedPages.map((page) => ({ id: `table-${page}`, kind: 'table', text: 'PM2.5 | 75 | 35',
      sectionId: 'section-0', sectionPath: [], start: 0, end: 16, pageStart: page, pageEnd: page,
      rows: [['Pollutant', 'Daily', 'Annual'], ['PM2.5', '75', '35']], headerRows: 1 })) };
}

test('automatic PDF routing keeps a simple single-column page and small logo on the fast path', async () => {
  let structuredCalls = 0;
  const events: Array<Record<string, string | number>> = [];
  const parsed = await parseStructuredKnowledge(routingPdf([simplePdfPage + '\nq 20 0 0 20 540 740 cm /Im0 Do Q', '']), 'simple.pdf', {
    parseStructuredPdf: async () => { structuredCalls++; throw new Error('must not run'); },
    onFastPdfEvent: (name, details) => { if (name === 'AUTO_PDF_ROUTE_SELECTED') events.push(details); },
  });
  assert.equal(parsed.parserName, 'pdfjs');
  assert.equal(structuredCalls, 0);
  assert.equal(parsed.pageCount, 2);
  assert.match(parsed.text, /Samples are collected/);
  assert.ok(parsed.blocks.every((block) => block.pageStart === 1));
  assert.match(parsed.parserVersion, /v3-source-geometry/);
  const location = parsed.blocks[0].sourceLocations?.[0];
  assert.ok(location);
  assert.equal(location.page, 1);
  const [x, y, width, height] = location.box;
  assert.ok(x >= 0 && y >= 0 && width > 0 && height > 0 && x + width <= 1 && y + height <= 1);
  assert.ok(x <= 50 / 612 && x + width > 50 / 612);
  assert.ok(y <= (792 - 730) / 792 && y + height >= (792 - 682) / 792);
  assert.ok(parsed.capabilities.includes('autoPdfRouting'));
  assert.equal(events[0].route, 'NATIVE');
  assert.ok(!JSON.stringify(events).includes('monitoring report'));
});

test('automatic PDF routing delegates bordered and borderless tables and two columns', async (t) => {
  const borderless = [630, 600, 570].flatMap((y, index) => [pdfText(50, y, `Row ${index}`), pdfText(220, y, '75'), pdfText(370, y, '35')]).join('\n');
  const columns = [730, 706, 682].flatMap((y) => [pdfText(50, y, 'Left column content.'), pdfText(350, y, 'Right column content.')]).join('\n');
  for (const [name, page] of [['bordered', tablePdfPage], ['borderless', borderless], ['columns', columns]]) {
    await t.test(name, async () => {
      let calls = 0;
      const parsed = await parseStructuredKnowledge(routingPdf([page]), `${name}.pdf`, {
        parseStructuredPdf: async () => { calls++; return structuredPdfFixture(1); },
      });
      assert.equal(calls, 1);
      assert.equal(parsed.parserName, 'docling');
      assert.deepEqual(parsed.blocks[0].rows?.[1], ['PM2.5', '75', '35']);
      assert.equal(parsed.blocks[0].pageStart, 1);
    });
  }
});

test('automatic PDF routing recovers scan-only and mixed-page files without losing page provenance', async () => {
  for (const pages of [[imagePdfPage], [simplePdfPage, imagePdfPage]]) {
    let calls = 0;
    const parsed = await parseStructuredKnowledge(routingPdf(pages), 'scan.pdf', {
      parseStructuredPdf: async () => { calls++; return structuredPdfFixture(pages.length); },
    });
    assert.equal(calls, 1);
    assert.equal(parsed.pageCount, pages.length);
    assert.ok(parsed.blocks.some((block) => block.pageStart === pages.length));
  }
  await assert.rejects(parseStructuredKnowledge(routingPdf([simplePdfPage, imagePdfPage]), 'missing-scan.pdf', {
    parseStructuredPdf: async () => structuredPdfFixture(2, [1]),
  }), /OCR_EMPTY_RESULT/);
  await assert.rejects(parseStructuredKnowledge(routingPdf([simplePdfPage, imagePdfPage]), 'missing-page.pdf', {
    parseStructuredPdf: async () => structuredPdfFixture(1),
  }), /PDF_STRUCTURED_PARSE_INCOMPLETE/);
});

test('a raster skipped by PDF.js image safety limits cannot certify its page as simple', async () => {
  let calls = 0;
  const parsed = await parseStructuredKnowledge(routingPdf([simplePdfPage + '\n' + imagePdfPage], false, 5000), 'large-raster.pdf', {
    parseStructuredPdf: async () => { calls++; return structuredPdfFixture(1); },
  });
  assert.equal(calls, 1);
  assert.equal(parsed.parserName, 'docling');
});

test('low quality glyphs, rotated text and competing text geometry are not certified as simple', () => {
  const item = { str: 'Readable text repeated through a complete document paragraph.',
    transform: [12, 0, 0, 12, 50, 700], width: 300, height: 12, dir: 'ltr' };
  const assess = (items: typeof item[]) => assessPdfPage({ width: 612, height: 792, items,
    operators: { fnArray: [], argsArray: [] }, ops: {} });
  assert.ok(assess([{ ...item, str: '\ufffd'.repeat(10) + item.str }]).reasons.includes('LOW_TEXT_QUALITY'));
  assert.ok(assess([{ ...item, transform: [0, 12, -12, 0, 50, 700] }]).reasons.includes('NON_HORIZONTAL_TEXT'));
  assert.ok(assess([item, { ...item, transform: [12, 0, 0, 12, 100, 700] }]).reasons.includes('OVERLAPPING_TEXT'));
});

test('complex PDF structure failures remain failures instead of publishing flattened native text', async () => {
  for (const code of ['DOCLING_MODELS_NOT_READY', 'DOCLING_PARSE_FAILED', 'OCR_FAILED', 'OPERATION_CANCELLED']) {
    const failure = Object.assign(new Error(code), { code });
    await assert.rejects(parseStructuredKnowledge(routingPdf([tablePdfPage]), 'table.pdf', {
      parseStructuredPdf: async () => { throw failure; },
    }), (error) => error === failure);
  }
  await assert.rejects(parseStructuredKnowledge(routingPdf([tablePdfPage]), 'table.pdf'), /STRUCTURED_PARSER_UNAVAILABLE/);
});

test('invalid, encrypted, oversized and cancelled PDFs never retry through structure parsing', async () => {
  let calls = 0;
  const parseStructuredPdf = async () => { calls++; return structuredPdfFixture(1); };
  const hasCode = (code: string) => (error: unknown) => error instanceof FastPdfError && error.code === code;
  await assert.rejects(parseStructuredKnowledge(Buffer.from('not a PDF'), 'invalid.pdf', { parseStructuredPdf }), hasCode('FAST_PDF_INVALID_CONTENT'));
  await assert.rejects(parseStructuredKnowledge(routingPdf([simplePdfPage], true), 'encrypted.pdf', { parseStructuredPdf }), hasCode('FAST_PDF_PASSWORD_PROTECTED'));
  await assert.rejects(parseStructuredKnowledge(Buffer.alloc(15 * 1024 * 1024 + 1), 'large.pdf', { parseStructuredPdf }), /DOCUMENT_TOO_LARGE/);
  await assert.rejects(parseStructuredKnowledge(routingPdf([simplePdfPage, simplePdfPage]), 'pages.pdf', { parseStructuredPdf, maxPdfPages: 1 }), hasCode('PDF_TOO_MANY_PAGES'));
  await assert.rejects(parseStructuredKnowledge(routingPdf([simplePdfPage]), 'cancelled.pdf', { parseStructuredPdf, signal: AbortSignal.abort() }), /OPERATION_CANCELLED/);
  const controller = new AbortController();
  await assert.rejects(parseStructuredKnowledge(routingPdf([imagePdfPage]), 'cancel-during-routing.pdf', {
    parseStructuredPdf, signal: controller.signal,
    onFastPdfEvent: (name) => { if (name === 'AUTO_PDF_ROUTE_SELECTED') controller.abort(); },
  }), /OPERATION_CANCELLED/);
  assert.equal(calls, 0);
});

test('RRF rewards agreement between channels and counts duplicate IDs once', () => {
  const ranks = fuseKnowledgeRanks(['keyword-only', 'shared', 'shared'], ['shared', 'semantic-only']);
  assert.equal(ranks[0].id, 'shared');
  assert.deepEqual(ranks[0].methods, ['KEYWORD', 'SEMANTIC']);
  assert.equal(ranks[0].score, 1 / 62 + 1 / 61);
  assert.equal(ranks.length, 3);
});

test('knowledge budget subtracts every reservation and respects the knowledge cap', () => {
  const input = { modelContext: 10000, system: 500, history: 1000, query: 100,
    attachments: 200, tools: 300, toolReserve: 400, outputReserve: 1500, safetyMargin: 50 };
  assert.equal(remainingKnowledgeBudget(input), 5950);
  assert.equal(remainingKnowledgeBudget({ ...input, knowledgeLimit: 2000 }), 2000);
  assert.equal(remainingKnowledgeBudget({ ...input, modelContext: 200 }), 0);
  assert.equal(remainingKnowledgeBudget({ ...input, history: NaN }), 0);
});

test('explicit standard edition cannot be satisfied by another edition or an unversioned title', () => {
  const [entity] = extractExplicitKnowledgeEntities('根据 GB 3095-2012 空气质量限值是多少？');
  assert.equal(entity.key, 'GB3095');
  assert.equal(entity.edition, '2012');
  assert.equal(explicitKnowledgeEntityMatchesText(entity, 'GB3095-2012 环境空气质量标准.pdf'), true);
  assert.equal(explicitKnowledgeEntityMatchesText(entity, 'GB3095-2025 环境空气质量标准.pdf'), false);
  assert.equal(explicitKnowledgeEntityMatchesText(entity, 'GB3095 环境空气质量标准.pdf'), false);
  assert.equal(resolveExplicitKnowledgeEntityCoverage('GB3095-2012', ['GB3095-2025.pdf'])[0].status, 'MISSING');
  assert.equal(extractExplicitKnowledgeEntities('GB/T 12345—2020')[0].key, 'GBT12345');
});

test('markdown structure, table raw values and stable IDs survive manifest generation', async () => {
  const markdown = '# 环境监测\n\n## 大气\n\n排放限值单位为 mg/m³。\n\n' +
    '| 污染物 | 日平均 | 年平均 |\n| --- | --- | --- |\n| PM2.5 | 75 | 35 |\n| SO2 | 150 | 60 |\n';
  const parsed = await parseStructuredKnowledge(Buffer.from(markdown), 'GB3095-2012.md');
  const table = parsed.blocks.find((block) => block.kind === 'table');
  assert.ok(table);
  assert.deepEqual(table.rows?.[1], ['PM2.5', '75', '35']);
  assert.deepEqual(table.sectionPath, ['环境监测', '大气']);
  const input = { tenantId: 'account-a', knowledgeBaseId: 'kb-a', documentId: 'doc-a', chunkSize: 1000, chunkOverlap: 100 };
  const manifest = await createKnowledgeManifest(parsed, input);
  const repeated = await createKnowledgeManifest(parsed, input);
  assert.equal(manifest.retrievalRevision, repeated.retrievalRevision);
  assert.deepEqual(manifest.chunks.map((chunk) => chunk.id), repeated.chunks.map((chunk) => chunk.id));
  const tableChunk = manifest.chunks.find((chunk) => chunk.sourceType === 'TABLE');
  assert.ok(tableChunk);
  assert.match(tableChunk.rawText, /PM2\.5 \| 75 \| 35/);
  assert.match(tableChunk.embeddingText, /GB3095-2012\.md\n环境监测\n大气/);
});

test('table selection retains source values and honors a strict evidence budget', async () => {
  const parsed = await parseStructuredKnowledge(Buffer.from('# 大气\n\n' +
    '| 污染物 | 日平均 | 年平均 |\n| --- | --- | --- |\n| PM2.5 | 75 | 35 |\n| SO2 | 150 | 60 |\n'), '空气质量.md');
  const manifest = await createKnowledgeManifest(parsed, {
    tenantId: 'account-a', knowledgeBaseId: 'kb-a', documentId: 'doc-a', chunkSize: 1000, chunkOverlap: 100,
  });
  const ranks = fuseKnowledgeRanks(manifest.chunks.map((chunk) => chunk.id), []);
  const input = { manifests: [manifest], ranks, query: 'PM2.5 的日平均限值是多少？',
    tokenBudget: 1000, countTokens: (text: string) => text.length, topK: 6 };
  const selected = selectKnowledgeEvidence(input);
  assert.ok(selected.evidence.some((item) => item.text.includes('75')));
  assert.ok(selected.evidence.some((item) => item.sourceType === 'TABLE'));
  assert.ok(selected.tokens <= input.tokenBudget);
  const tight = selectKnowledgeEvidence({ ...input, tokenBudget: 20 });
  assert.equal(tight.evidence.length, 0);
  assert.equal(tight.tokens, 0);
});

test('parser auth failures never silently fall back to a less capable parser', () => {
  assert.equal(isStructuredParserFallbackError({ code: 'DOCLING_MODELS_NOT_READY' }), true);
  assert.equal(isStructuredParserFallbackError({ code: 'DOCLING_MODELS_NOT_READY', status: 401 }), false);
  assert.equal(isStructuredParserFallbackError({ code: 'DOCLING_PARSE_FAILED', status: 403 }), false);
});

test('Markdown filename alias retains structured headings', async () => {
  const parsed = await parseStructuredKnowledge(Buffer.from('# Alias\n\nMarkdown document.'), 'document.markdown');
  assert.equal(parsed.parserName, 'mdast');
  assert.ok(parsed.blocks.some((block) => block.kind === 'heading' && block.text === 'Alias'));
});

test('table notes distinguish Chinese retrieval annotations from unchanged source cells', () => {
  const block: KnowledgeBlock = { id: 'table', tableId: 'table', kind: 'table', text: '', sectionId: 'air', sectionPath: ['大气'], start: 0, end: 0,
    headerRows: 1, rows: [['', '日平均', '年平均'], ['PM2.5', '75', '35'], ['SO2', '150', '']] };
  const complete = resolveTableEvidence(block, 'PM2.5 的日平均和年平均限值分别是多少？');
  assert.ok(complete);
  assert.match(complete.text, /【检索注解】表格摘录（仅包含选中行列，数值沿用原文）/);
  assert.match(complete.text, /请求覆盖：完整；2\/2；不补推缺失值/);
  assert.match(complete.text, /原表第2行；行标签：PM2\.5/);
  assert.match(complete.text, /第1列（原表未标注列名） = PM2\.5/);
  assert.match(complete.text, /日平均 = 75\n年平均 = 35/);
  assert.deepEqual(complete.rowIndexes, [1]);
  assert.deepEqual(complete.columnIndexes, [0, 1, 2]);
  const partial = resolveTableEvidence(block, 'SO2 的日平均和年平均限值分别是多少？');
  assert.ok(partial);
  assert.match(partial.text, /请求覆盖：部分；1\/2；不补推缺失值/);
  assert.match(partial.text, /日平均 = 150\n年平均 = 【检索注解：原单元格为空】/);
  assert.deepEqual(partial.rowIndexes, [2]);
  assert.equal(partial.diagnostics.selectedCellCount, 1);
  assert.equal(partial.diagnostics.expectedCellCount, 2);
  assert.deepEqual(block.rows?.[2], ['SO2', '150', '']);
  assert.doesNotMatch(complete.text + partial.text, /Selected source|Requested cell|Source row|Column \d|empty source cell/);
});

test('contextual table header explanations remain explicitly labeled as retrieval interpretation', () => {
  const block: KnowledgeBlock = { id: 'table', tableId: 'table', kind: 'table', text: '', sectionId: 'air', sectionPath: ['大气'], start: 0, end: 0,
    headerRows: 2, rows: [['污染物', '一级', '二级'], ['名称', '日平均', '日平均'], ['PM2.5', '75', '35']] };
  const rule: KnowledgeBlock = { id: 'rule-1', kind: 'paragraph', text: '一级自2020年1月1日起执行；二级自2021年1月1日起执行。', sectionId: 'air', sectionPath: ['大气'], start: 0, end: 0, pageStart: 2 };
  const resolved = resolveTableEvidence(block, 'PM2.5 正式日平均限值是多少？', [rule]);
  assert.ok(resolved);
  assert.match(resolved.text, /【检索注解】表头对应说明/);
  assert.match(resolved.text, /“正式”对应“二级”/);
  assert.match(resolved.text, /该对应为检索解释，表头名称沿用原文/);
  assert.match(resolved.text, /二级 \/ 日平均 = 35/);
  assert.deepEqual(resolved.columnIndexes, [0, 2]);
  assert.doesNotMatch(resolved.text, /Header interpretation|Source header names/);
});

async function comparisonManifest(title = 'GB3095-2026.md', documentId = 'comparison') {
  const blocks: KnowledgeBlock[] = [
    { id: 'heading', kind: 'heading', headingLevel: 1, text: '4.2 空气质量要求', sectionId: 'limits', sectionPath: ['4.2 空气质量要求'], start: 0, end: 0 },
    { id: 'intro', kind: 'paragraph', text: '一类区适用一级浓度限值，二类区适用二级浓度限值。见表1。', sectionId: 'limits', sectionPath: ['4.2 空气质量要求'], start: 0, end: 0 },
    { id: 'table', tableId: 'table-1', kind: 'table', text: '', caption: '表1 基本项目浓度限值', sectionId: 'limits', sectionPath: ['4.2 空气质量要求'], pageStart: 6, pageEnd: 6, start: 0, end: 0,
      headerRows: 2, rows: [
        ['序号', '污染物项目', '平均时间', '过渡阶段浓度限值', '过渡阶段浓度限值', '浓度限值', '浓度限值', '单位'],
        ['序号', '污染物项目', '平均时间', '一级', '二级', '一级', '二级', '单位'],
        ['6', '颗粒物（粒径小于等', '年平均', '101', '102', '103', '104', 'μg/m³'],
        ['6', '于2.5 μm，PM2.5）', '日平均', '201', '202', '203', '204', 'μg/m³'],
      ] },
    { id: 'caption', kind: 'paragraph', text: '表1 基本项目浓度限值', sectionId: 'limits', sectionPath: ['4.2 空气质量要求'], pageStart: 7, pageEnd: 7, start: 0, end: 0 },
    { id: 'phase', kind: 'paragraph', text: '过渡阶段浓度限值自2026年3月1日起执行；浓度限值自2031年1月1日起实施。', sectionId: 'limits', sectionPath: ['4.2 空气质量要求'], pageStart: 7, pageEnd: 7, start: 0, end: 0 },
    { id: 'other-heading', kind: 'heading', headingLevel: 1, text: '5 其他要求', sectionId: 'other', sectionPath: ['5 其他要求'], start: 0, end: 0 },
    { id: 'other-prose', kind: 'paragraph', text: '其他要求见表2。', sectionId: 'other', sectionPath: ['5 其他要求'], start: 0, end: 0 },
    { id: 'other', tableId: 'other-table', kind: 'table', text: '', caption: '表2 其他项目', sectionId: 'other', sectionPath: ['5 其他要求'], start: 0, end: 0,
      headerRows: 1, rows: [['污染物', '年平均'], ['SO2', '999']] },
  ];
  for (const [order, block] of blocks.entries()) { block.order = order; if (block.kind === 'table') block.text = serializeKnowledgeTable(block); }
  const parsed: ParsedDocument = { title, text: blocks.map(block => block.text).join('\n\n'), sourceHash: documentId,
    parserVersion: 'source-generated-fixture', capabilities: ['tables', 'headings'], limitations: [], blocks };
  return createKnowledgeManifest(parsed, { tenantId: 'owner', knowledgeBaseId: 'kb', documentId, chunkSize: 1000, chunkOverlap: 100 });
}

test('caption-only recall recovers the relevant source table with both averaging periods and column groups', async () => {
  const manifest = await comparisonManifest();
  const ranks = fuseKnowledgeRanks(manifest.chunks.filter(chunk => chunk.sourceType !== 'TABLE' && chunk.sectionId === 'limits').map(chunk => chunk.id), []);
  const query = '根据GB3095-2026，PM25年平均和日平均浓度限值分别是多少？请对比一类区、二类区在过渡阶段和正式实施阶段的不同限值，以表格形式展示，并注明单位。';
  const originalRows = structuredClone(manifest.blocks.find(block => block.id === 'table')!.rows);
  const selected = selectKnowledgeEvidence({ manifests: [manifest], ranks, query, tokenBudget: 6000, countTokens: text => text.length, topK: 3 });
  assert.equal(selected.evidence[0].sourceType, 'TABLE');
  assert.equal(selected.evidence[0].tableSelection?.selectionCompleteness, 'COMPLETE');
  assert.equal(selected.evidence[0].tableSelection?.selectedCellCount, 8);
  for (const value of ['101', '102', '103', '104', '201', '202', '203', '204', 'μg/m³']) assert.ok(selected.evidence[0].text.includes(value), value);
  assert.ok(selected.evidence.some(item => item.text.includes('一类区适用一级')));
  assert.ok(selected.evidence.some(item => item.text.includes('2031年1月1日')));
  assert.ok(selected.evidence.every(item => item.tableId !== 'other-table'));
  assert.equal(selected.evidence.filter(item => item.tableId === 'table-1').length, 1);
  assert.ok(selected.tokens <= 6000 && selected.evidence.length <= 3);
  assert.deepEqual(manifest.blocks.find(block => block.id === 'table')!.rows, originalRows);
  const tight = selectKnowledgeEvidence({ manifests: [manifest], ranks, query, tokenBudget: 20, countTokens: text => text.length, topK: 1 });
  assert.equal(tight.evidence.length, 0);
  assert.equal(tight.tokens, 0);
});

test('source-table supplementation respects named editions, authorized manifests and requested subtrees', async () => {
  const current = await comparisonManifest();
  const older = await comparisonManifest('GB3095-2012.md', 'older');
  const noEdition = await comparisonManifest('GB3095.md', 'unknown-edition');
  const unrelated = await comparisonManifest('Different document.md', 'unranked');
  const tableRanks = [older, noEdition, current].flatMap(source => source.chunks.filter(chunk => chunk.sourceType === 'TABLE').map(chunk => ({ id: chunk.id, score: 1, methods: ['SEMANTIC' as const] })));
  const query = '根据GB3095-2026，PM2.5日平均浓度限值是多少？';
  const selected = selectKnowledgeEvidence({ manifests: [older, noEdition, current, unrelated], ranks: tableRanks, query,
    tokenBudget: 6000, countTokens: text => text.length, topK: 1 });
  assert.equal(selected.evidence.length, 1);
  assert.equal(selected.evidence[0].documentId, current.documentId);
  const missing = selectKnowledgeEvidence({ manifests: [older, noEdition], ranks: tableRanks, query,
    tokenBudget: 6000, countTokens: text => text.length, topK: 1 });
  assert.equal(missing.evidence.length, 0, 'a requested edition must not be replaced by an older or unspecified edition');
  const otherSection = current.chunks.find(chunk => chunk.sourceType !== 'TABLE' && chunk.sectionId === 'other')!;
  const scoped = selectKnowledgeEvidence({ manifests: [current], ranks: [{ id: otherSection.id, score: 1, methods: ['KEYWORD'] }],
    query: '第5章中PM2.5日平均浓度限值是多少？', tokenBudget: 6000, countTokens: text => text.length, topK: 6 });
  assert.ok(scoped.evidence.every(item => item.tableId !== 'table-1'));
  const noHits = selectKnowledgeEvidence({ manifests: [unrelated], ranks: [], query: 'PM2.5年平均浓度限值是多少？',
    tokenBudget: 6000, countTokens: text => text.length, topK: 6 });
  assert.equal(noHits.evidence.length, 0);
});

test('a text-only section does not suppress a separately retrieved table in that section', async () => {
  const manifest = await comparisonManifest();
  const text = manifest.chunks.find(chunk => chunk.sourceType !== 'TABLE' && chunk.sectionId === 'limits')!;
  const table = manifest.chunks.find(chunk => chunk.tableId === 'table-1')!;
  // A generic question has no high-confidence table promotion. It still must
  // not mistake text-only SECTION coverage for coverage of the table body.
  const selected = selectKnowledgeEvidence({ manifests: [manifest], ranks: [{ id: text.id, score: 2, methods: ['KEYWORD'] }, { id: table.id, score: 1, methods: ['SEMANTIC'] }],
    query: '这部分有什么内容？', tokenBudget: 6000, countTokens: value => value.length, topK: 6 });
  assert.ok(selected.evidence.some(item => item.sourceType === 'TEXT'));
  assert.ok(selected.evidence.some(item => item.tableId === 'table-1' && item.text.includes('204')));
});

test('comparison documents retain the requested edition and exclude conflicting source rows and columns', async () => {
  const title = 'GB3095-2012与GB3095-2026对照.md';
  const query = '根据GB3095-2026，PM2.5年平均浓度限值是多少？';
  const source = await comparisonManifest(title, 'edition-comparison');
  const original = source.blocks.find(block => block.id === 'table')!;
  const cases: Array<{ rows: string[][]; headerRows: number }> = [
    { rows: [['标准编号', '污染物', '年平均'], ['GB3095-2012', 'PM2.5', '111'], ['GB3095-2026', 'PM2.5', '222']], headerRows: 1 },
    { rows: [['版本', '污染物', '年平均'], ['2012', 'PM2.5', '111'], ['2026', 'PM2.5', '222']], headerRows: 1 },
    { rows: [['污染物', 'GB3095-2012', 'GB3095-2026'], ['污染物', '年平均', '年平均'], ['PM2.5', '111', '222']], headerRows: 2 },
    { rows: [['污染物', '2012版', '2026版'], ['污染物', '年平均', '年平均'], ['PM2.5', '111', '222']], headerRows: 2 },
  ];
  for (const fixture of cases) {
    const block = { ...original, rows: fixture.rows, headerRows: fixture.headerRows };
    const before = structuredClone(block.rows);
    const resolved = resolveTableEvidence(block, query);
    assert.ok(resolved, JSON.stringify(fixture));
    assert.match(resolved.text, /222/);
    assert.doesNotMatch(resolved.text, /111/);
    assert.deepEqual(block.rows, before);
  }
  const ranks = fuseKnowledgeRanks(source.chunks.filter(chunk => chunk.sourceType !== 'TABLE' && chunk.sectionId === 'limits').map(chunk => chunk.id), []);
  const selected = selectKnowledgeEvidence({ manifests: [source], ranks, query, tokenBudget: 6000, countTokens: text => text.length, topK: 1 });
  assert.equal(selected.evidence[0]?.tableId, 'table-1', 'a matching edition in a comparison title must remain usable');
  const obsoleteOnly = { ...original, rows: [['版本', '污染物', '年平均'], ['2012', 'PM2.5', '111']], headerRows: 1 };
  assert.equal(resolveTableEvidence(obsoleteOnly, query), undefined);
  const obsoleteManifest = await createKnowledgeManifest({ ...source, blocks: source.blocks.map(block => block.id === original.id ? { ...obsoleteOnly, text: serializeKnowledgeTable(obsoleteOnly) } : block) },
    { tenantId: 'owner', knowledgeBaseId: 'kb', documentId: 'obsolete-table', chunkSize: 1000, chunkOverlap: 100 });
  const obsoleteSelected = selectKnowledgeEvidence({ manifests: [obsoleteManifest], ranks: fuseKnowledgeRanks(obsoleteManifest.chunks.map(chunk => chunk.id), []),
    query, tokenBudget: 6000, countTokens: text => text.length, topK: 6 });
  assert.ok(obsoleteSelected.evidence.every(item => item.tableId !== 'table-1'), 'fallback table expansion must not restore an explicitly conflicting edition');
});

test('a precisely named standard table outranks supporting standards without removing their ordinary evidence', async () => {
  const target = await comparisonManifest('GB3095-2026.md', 'target');
  const supporting = await comparisonManifest('HJ633-2026.md', 'supporting');
  const ranks = [supporting, target].flatMap(source => source.chunks.filter(chunk => chunk.tableId === 'table-1').map(chunk => ({ id: chunk.id, score: 1, methods: ['SEMANTIC' as const] })));
  const query = '根据GB3095-2026，PM2.5年平均浓度限值是多少？';
  const select = (topK: number) => selectKnowledgeEvidence({ manifests: [supporting, target], ranks, query,
    tokenBudget: 12000, countTokens: text => text.length, topK });
  assert.equal(select(1).evidence[0]?.documentId, 'target');
  assert.ok(select(6).evidence.some(item => item.documentId === 'supporting'), 'supporting standards remain usable after the requested standard');
});

test('a primary table keeps its applicability and phase rules ahead of weakly related tables', async () => {
  const target = await comparisonManifest('GB3095-2026.md', 'target-rules');
  const supporting = await comparisonManifest('HJ633-2026.md', 'supporting-rules');
  const weakTables = Array.from({ length: 6 }, (_, index): KnowledgeBlock => ({
    id: `weak-${index}`, tableId: `weak-${index}`, kind: 'table', text: '', caption: `表${index + 3} 监测数据`,
    sectionId: `weak-${index}`, sectionPath: [`监测项目${index}`], start: 0, end: 0,
    headerRows: 1, rows: [['污染物', '年平均'], ['PM2.5', String(900 + index)]],
  }));
  for (const block of weakTables) block.text = serializeKnowledgeTable(block);
  const many = await createKnowledgeManifest({ ...supporting, blocks: weakTables },
    { tenantId: 'owner', knowledgeBaseId: 'kb', documentId: 'many-tables', chunkSize: 1000, chunkOverlap: 100 });
  const ranks = fuseKnowledgeRanks([...many.chunks, ...target.chunks].map(chunk => chunk.id), []);
  const query = '根据GB3095-2026，PM25年平均和日平均浓度限值分别是多少？请对比一类区、二类区在过渡阶段和正式实施阶段的不同限值，并注明单位。';
  const choose = (topK: number) => selectKnowledgeEvidence({ manifests: [many, target], ranks, query,
    tokenBudget: 12000, countTokens: text => text.length, topK });
  const compact = choose(2);
  assert.equal(compact.evidence.length, 2);
  assert.equal(compact.evidence[0].tableId, 'table-1');
  assert.equal(compact.evidence[1].mode, 'CHUNK');
  const complete = choose(6);
  assert.equal(complete.evidence[0].tableId, 'table-1');
  assert.ok(complete.evidence.some(item => item.mode === 'CHUNK' && item.text.includes('一类区适用一级')));
  assert.ok(complete.evidence.some(item => item.mode === 'CHUNK' && item.text.includes('2031年1月1日') && item.pageStart === 7));
  assert.ok(complete.evidence.some(item => item.documentId === 'many-tables'), 'remaining slots may still include useful auxiliary tables');
  assert.equal(complete.evidence[0].pageStart, 6);
  assert.equal(complete.evidence[0].pageEnd, 6);
  assert.doesNotMatch(complete.evidence[0].text, /一类区适用一级/);
  assert.ok(complete.tokens <= 12000 && complete.evidence.length <= 6);
});

async function namedResourceManifest() {
  const template = await comparisonManifest('部署规划.md', 'named-resources');
  const blocks: KnowledgeBlock[] = [
    { id: 'front', kind: 'paragraph', text: '本规划包括资源管理和申请材料。', sectionId: 'front', sectionPath: ['概述'], pageStart: 1, pageEnd: 1, start: 0, end: 0 },
    { id: 'intro', kind: 'paragraph', text: '服务资源分级配置标准按基础级和扩展级执行，所有项目均按原始计量口径。', sectionId: 'resources', sectionPath: ['资源配置'], pageStart: 2, pageEnd: 2, start: 0, end: 0 },
    { id: 'resource-table', tableId: 'resource-table', kind: 'table', text: '', caption: '表1 服务资源分级配置标准', sectionId: 'resources', sectionPath: ['资源配置'], pageStart: 3, pageEnd: 3, start: 0, end: 0,
      headerRows: 1, rows: [['资源项目', '基础级', '扩展级', '单位'], ...Array.from({ length: 14 }, (_, index) => [`资源${String(index + 1).padStart(2, '0')}`, `${101 + index}`, `${201 + index}`, '份'])] },
    { id: 'resource-caption', kind: 'paragraph', text: '表1 服务资源分级配置标准', sectionId: 'resources', sectionPath: ['资源配置'], pageStart: 3, pageEnd: 3, start: 0, end: 0 },
    { id: 'phase', kind: 'paragraph', text: '服务资源分级配置标准自2031年1月1日起执行；此前采用过渡阶段配置。', sectionId: 'resources', sectionPath: ['资源配置'], pageStart: 4, pageEnd: 4, start: 0, end: 0 },
    { id: 'wrong-table', tableId: 'wrong-table', kind: 'table', text: '', caption: '表2 申请材料清单', sectionId: 'materials', sectionPath: ['申请材料'], pageStart: 5, pageEnd: 5, start: 0, end: 0,
      headerRows: 1, rows: [['编号', '名称', '说明'], ['1', '申请表', '已提交'], ['注', '分级配置标准', '仅为脚注，不是资源项目值']] },
  ];
  for (const [order, block] of blocks.entries()) { block.order = order; if (block.kind === 'table') block.text = serializeKnowledgeTable(block); }
  return createKnowledgeManifest({ ...template, blocks, text: blocks.map(block => block.text).join('\n\n') },
    { tenantId: 'owner', knowledgeBaseId: 'kb', documentId: 'named-resources', chunkSize: 1000, chunkOverlap: 100 });
}

test('a named table outranks a misleading footnote resolver and returns all source rows before related rules', async () => {
  const source = await namedResourceManifest();
  const query = '服务资源分级配置标准是啥';
  const right = source.chunks.find(chunk => chunk.tableId === 'resource-table')!;
  const wrong = source.chunks.find(chunk => chunk.tableId === 'wrong-table')!;
  const front = source.chunks.find(chunk => chunk.sectionId === 'front')!;
  const wrongBlock = source.blocks.find(block => block.tableId === 'wrong-table')!;
  assert.ok(resolveTableEvidence(wrongBlock, query), 'the regression includes a real generic-footnote row match');
  assert.equal(deterministicDirectTableRelevanceScore(query, wrongBlock.text), 0);
  const ranks = fuseKnowledgeRanks([wrong.id, front.id, right.id], []);
  const choose = (topK: number, tokenBudget = 6000) => selectKnowledgeEvidence({ manifests: [source], ranks, query,
    tokenBudget, countTokens: text => text.length, topK });
  const table = choose(1).evidence[0];
  assert.equal(table.tableId, 'resource-table');
  assert.equal(table.text, serializeKnowledgeTable(source.blocks.find(block => block.tableId === 'resource-table')!));
  assert.equal(table.text.split('\n').filter(line => /^资源\d+ \|/.test(line)).length, 14);
  assert.match(table.text, /基础级 \| 扩展级 \| 单位/);
  const bilingual = selectKnowledgeEvidence({ manifests: [source], ranks, query,
    relevanceQuery: `${query}\nWhat are the tiered service resource configuration standards?`,
    tokenBudget: 6000, countTokens: text => text.length, topK: 1 });
  assert.equal(bilingual.evidence[0].text, table.text, 'translation hints cannot replace the original whole-table intent');
  const complete = choose(6);
  assert.ok(complete.evidence.some(item => item.mode === 'CHUNK' && item.text.includes('按基础级和扩展级执行') && item.pageStart === 2));
  assert.ok(complete.evidence.some(item => item.mode === 'CHUNK' && item.text.includes('2031年1月1日') && item.pageStart === 4));
  assert.ok(complete.evidence.every(item => item.mode !== 'CHUNK' || item.text !== '表1 服务资源分级配置标准'));
  assert.deepEqual([table.pageStart, table.pageEnd], [3, 3]);
  assert.equal(choose(1, 20).evidence.length, 0);
  assert.ok(complete.tokens <= 6000 && complete.evidence.length <= 6);
});

test('named-table recall can cross hit sections but cannot widen authorization, versions or an explicit chapter', async () => {
  const source = await namedResourceManifest();
  const front = source.chunks.find(chunk => chunk.sectionId === 'front')!;
  const query = '服务资源分级配置标准是什么';
  const selected = selectKnowledgeEvidence({ manifests: [source], ranks: fuseKnowledgeRanks([front.id], []), query,
    tokenBudget: 6000, countTokens: text => text.length, topK: 3 });
  assert.equal(selected.evidence[0].tableId, 'resource-table');
  const noHit = selectKnowledgeEvidence({ manifests: [source], ranks: [], query,
    tokenBudget: 6000, countTokens: text => text.length, topK: 3 });
  assert.equal(noHit.evidence.length, 0);
  const absent = selectKnowledgeEvidence({ manifests: [], ranks: fuseKnowledgeRanks([front.id], []), query,
    tokenBudget: 6000, countTokens: text => text.length, topK: 3 });
  assert.equal(absent.evidence.length, 0);
  const old = { ...source, title: 'GB3095-2012.md' };
  const wrongEdition = selectKnowledgeEvidence({ manifests: [old], ranks: fuseKnowledgeRanks([front.id], []), query: `根据GB3095-2026，${query}`,
    tokenBudget: 6000, countTokens: text => text.length, topK: 3 });
  assert.equal(wrongEdition.evidence.length, 0);
  const parsed = await parseStructuredKnowledge(Buffer.from('# 第一章部署规划\n\n## 服务资源分级配置标准\n\n| 资源项目 | 基础级 |\n| --- | --- |\n| 资源01 | 123 |\n\n# 第二章操作指南\n\n## 操作步骤\n\n这里是操作流程。'), '操作手册.md');
  const chapters = await createKnowledgeManifest(parsed, { tenantId: 'owner', knowledgeBaseId: 'kb', documentId: 'chapters', chunkSize: 1000, chunkOverlap: 100 });
  const constrained = selectKnowledgeEvidence({ manifests: [chapters], ranks: fuseKnowledgeRanks(chapters.chunks.map(chunk => chunk.id), []),
    query: '第二章中服务资源分级配置标准是什么？', tokenBudget: 6000, countTokens: text => text.length, topK: 6 });
  assert.ok(constrained.evidence.every(item => item.sourceType !== 'TABLE'));
  const headingOnly = selectKnowledgeEvidence({ manifests: [chapters], ranks: fuseKnowledgeRanks(chapters.chunks.filter(chunk => chunk.sourceType !== 'TABLE').map(chunk => chunk.id), []),
    query, tokenBudget: 6000, countTokens: text => text.length, topK: 1 });
  assert.equal(headingOnly.evidence[0]?.sourceType, 'TABLE', 'a sole table may inherit an explicit enclosing heading');
});

test('whole-table edition projection never restores excluded source versions through fallback or comparison coverage', async () => {
  const template = await namedResourceManifest();
  const target = template.blocks.find(block => block.tableId === 'resource-table')!;
  const fixture = async (rows: string[][], headerRows: number, title = 'GB3095-2012与GB3095-2026对照.md') => {
    const table = { ...target, rows, headerRows };
    table.text = serializeKnowledgeTable(table);
    const blocks = template.blocks.map(block => block.id === target.id ? table : block);
    return createKnowledgeManifest({ ...template, title, blocks, text: blocks.map(block => block.text).join('\n\n') },
      { tenantId: 'owner', knowledgeBaseId: 'kb', documentId: title, chunkSize: 1000, chunkOverlap: 100 });
  };
  const variants = [
    { rows: [['资源项目', 'GB3095-2012', 'GB3095-2026'], ['资源项目', '基础级', '基础级'], ['资源01', '111', '222']], headers: 2 },
    { rows: [['资源项目', '2012版', '2026版'], ['资源项目', '基础级', '基础级'], ['资源01', '111', '222']], headers: 2 },
    { rows: [['版本', '资源项目', '基础级'], ['2012', '资源01', '111'], ['2026', '资源01', '222']], headers: 1 },
    { rows: [['标准编号', '资源项目', '基础级'], ['GB3095-2012', '资源01', '111'], ['GB3095-2026', '资源01', '222']], headers: 1 },
  ];
  for (const variant of variants) {
    const source = await fixture(variant.rows, variant.headers);
    const ranks = fuseKnowledgeRanks(source.chunks.map(chunk => chunk.id), []);
    const select = (query: string, budget = 6000) => selectKnowledgeEvidence({ manifests: [source], ranks, query,
      tokenBudget: budget, countTokens: text => text.length, topK: 6 });
    const single = select('根据GB3095-2026，服务资源分级配置标准是啥');
    assert.equal(single.evidence[0]?.tableId, 'resource-table');
    assert.match(single.evidence[0].text, /222/);
    assert.doesNotMatch(single.evidence.map(item => item.text).join('\n'), /111/);
    const compared = select('对比GB3095-2012与GB3095-2026的服务资源分级配置标准');
    assert.match(compared.evidence[0]?.text ?? '', /111/);
    assert.match(compared.evidence[0]?.text ?? '', /222/);
  }
  const current = await fixture(variants[0].rows, variants[0].headers);
  const supporting = await fixture(variants[0].rows, variants[0].headers, 'HJ633-2026.md');
  const coverage = selectKnowledgeEvidence({ manifests: [supporting, current],
    ranks: fuseKnowledgeRanks([supporting, current].flatMap(source => source.chunks.filter(chunk => chunk.tableId === 'resource-table').map(chunk => chunk.id)), []),
    query: '对比GB3095-2026与HJ633-2026的服务资源分级配置标准', tokenBudget: 6000, countTokens: text => text.length, topK: 2 });
  assert.deepEqual(new Set(coverage.evidence.map(item => item.documentId)), new Set([supporting.documentId, current.documentId]));
  assert.doesNotMatch(coverage.evidence.map(item => item.text).join('\n'), /111/, 'explicit multi-document coverage must use the same edition-scoped source table');
  const large = await fixture([['资源项目', '2012版', '2026版'], ['资源项目', '基础级', '基础级'],
    ...Array.from({ length: 400 }, (_, index) => [`资源${String(index).padStart(3, '0')}`, '111', '222'])], 2);
  const partial = selectKnowledgeEvidence({ manifests: [large], ranks: fuseKnowledgeRanks(large.chunks.map(chunk => chunk.id), []),
    query: '根据GB3095-2026，服务资源分级配置标准是啥', tokenBudget: 2700, countTokens: text => text.length, topK: 6 });
  assert.ok(partial.tokens <= 2700);
  assert.doesNotMatch(partial.evidence.map(item => item.text).join('\n'), /\|\s*111(?:\s*\||\s*(?:\n|$))/, 'raw row chunks must not restore a filtered-out edition when a projected full table does not fit');
});

test('explicit leaf chapters constrain named-table retrieval and a missing chapter cannot route into a different one', async () => {
  const parsed = await parseStructuredKnowledge(Buffer.from('# 第一章 服务资源分级配置标准\n\n| 项目 | 值 |\n| --- | --- |\n| 资源01 | 111 |\n\n# 第二章 操作指南\n\n这里是操作流程。'), '简单章节.md');
  const source = await createKnowledgeManifest(parsed, { tenantId: 'owner', knowledgeBaseId: 'kb', documentId: 'leaf-chapters', chunkSize: 1000, chunkOverlap: 100 });
  const select = (query: string) => selectKnowledgeEvidence({ manifests: [source], ranks: fuseKnowledgeRanks(source.chunks.map(chunk => chunk.id), []),
    query, tokenBudget: 6000, countTokens: text => text.length, topK: 6 });
  const second = select('第二章中服务资源分级配置标准是什么？');
  assert.ok(second.evidence.length > 0);
  assert.ok(second.evidence.every(item => item.sourceType !== 'TABLE'));
  assert.doesNotMatch(second.evidence.map(item => item.text).join('\n'), /111/);
  assert.equal(select('第三章中服务资源分级配置标准是什么？').evidence.length, 0);
});

async function editionSummaryManifest() {
  const parsed = await parseStructuredKnowledge(Buffer.from('# 第二章资源配置\n\n适用口径：基础配置统一使用份。\n\n| 资源项目 | GB3095-2012 | GB3095-2026 | 单位 |\n| --- | --- | --- | --- |\n| 资源A | 111 | 222 | 份 |'), '版本对照.md');
  return createKnowledgeManifest(parsed, { tenantId: 'owner', knowledgeBaseId: 'kb', documentId: 'edition-summary', chunkSize: 1000, chunkOverlap: 100 });
}

test('section summaries aggregate edition-scoped tables and retain applicable source prose', async () => {
  const source = await editionSummaryManifest();
  const selected = selectKnowledgeEvidence({ manifests: [source], ranks: fuseKnowledgeRanks(source.chunks.map(chunk => chunk.id), []),
    query: '根据GB3095-2026，总结第二章资源配置', tokenBudget: 6000, countTokens: text => text.length, topK: 6 });
  assert.equal(selected.evidence[0]?.mode, 'SECTION');
  const text = selected.evidence.map(item => item.text).join('\n');
  assert.match(text, /222/);
  assert.doesNotMatch(text, /111/);
  assert.match(text, /适用口径：基础配置统一使用份/);
  assert.match(text, /已排除其他版本的表格行列/);
  assert.ok(selected.tokens <= 6000 && selected.evidence.length <= 6);
});

test('full-document summaries cannot bypass edition projection with navigation or ordinary rank fallbacks', async () => {
  const source = await editionSummaryManifest();
  const ranks = fuseKnowledgeRanks(source.chunks.filter(chunk => chunk.sourceType === 'TABLE').map(chunk => chunk.id), []);
  for (const navigationDocumentIds of [undefined, [source.documentId]]) {
    const selected = selectKnowledgeEvidence({ manifests: [source], ranks, navigationDocumentIds,
      query: '根据GB3095-2026，总结版本对照.md全文', tokenBudget: 6000, countTokens: text => text.length, topK: 6 });
    assert.equal(selected.evidence[0]?.mode, 'SECTION', 'an edition-filtered view must not claim full original-document coverage');
    assert.equal(selected.evidence[0]?.sourceType, 'TEXT');
    const text = selected.evidence.map(item => item.text).join('\n');
    assert.match(text, /222/);
    assert.doesNotMatch(text, /111/);
    assert.match(text, /适用口径：基础配置统一使用份/);
  }
  const comparison = selectKnowledgeEvidence({ manifests: [source], ranks, navigationDocumentIds: [source.documentId],
    query: '根据GB3095-2012与GB3095-2026，总结版本对照.md全文', tokenBudget: 6000, countTokens: text => text.length, topK: 6 });
  assert.equal(comparison.evidence[0]?.mode, 'FULL_DOCUMENT');
  assert.equal(comparison.evidence[0]?.text, source.text);
  assert.match(comparison.evidence[0]?.text ?? '', /111/);
  assert.match(comparison.evidence[0]?.text ?? '', /222/);
});
