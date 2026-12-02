import assert from 'node:assert/strict';
import test from 'node:test';
import { matchPdfHighlights, planEvidencePreview, PREVIEW_HEIGHT, PREVIEW_WIDTH, wrapPreviewText } from '../client/src/preview-render.ts';
import type { EvidencePdfPreview, EvidencePreview, EvidencePreviewBlock } from '../src/shared/preview.ts';

const measure = (value: string) => [...value].length * 30;
const preview = (blocks: EvidencePreviewBlock[], format: EvidencePreview['format'] = 'markdown'): EvidencePreview => ({
  documentId: 'doc', revision: 'rev', filename: '中文证据.md', title: '中文证据', format, blocks, sourceText: '原始命中片段', truncated: false,
});
const table: EvidencePreviewBlock = {
  id: 't1', kind: 'table', text: '表1 环境空气质量浓度限值', caption: '表1 环境空气质量浓度限值', highlight: true, pageStart: 6, pageEnd: 6,
  headerRows: 1, rows: [['污染物', '平均时间', '一级', '二级', '单位'], ['PM2.5', '年平均', '15', '30', 'μg/m³'], ['PM2.5', '日平均', '35', '60', 'μg/m³']],
};
const pdf = (regions: EvidencePdfPreview['regions'], page = 6): EvidencePdfPreview => ({ version: 1, page, width: 1680, height: 2240, imageBase64: '', regions });
const tableRegion = { kind: 'table' as const, text: table.caption + '\n' + table.rows!.map(row => row.join(' | ')).join('\n'), box: [0.1, 0.2, 0.8, 0.5] as [number, number, number, number] };

test('source preview pagination preserves long Chinese text with bounded four megapixel pages', () => {
  const text = Array.from({ length: 140 }, (_, index) => `这是第${index}个中文原文片段。`).join('\n');
  const result = planEvidencePreview(preview([{ id: 'p', kind: 'paragraph', text, highlight: true }]), measure);
  assert.ok(result.pages.length > 2);
  assert.ok(PREVIEW_WIDTH * PREVIEW_HEIGHT < 4_000_000);
  const rendered = result.pages.flatMap(page => page.commands.filter(command => command.kind === 'text').map(command => command.text)).join('');
  assert.equal(rendered, text.replace(/\n/g, ''));
  assert.ok(result.pages.every(page => page.hasHighlight));
  assert.equal(result.truncated, false);
});

test('table preview repeats headers, preserves all rows and highlights only hit blocks', () => {
  const rows = [table.rows![0], ...Array.from({ length: 100 }, (_, index) => ['污染物' + index, '年平均', String(index), '30', 'μg/m³'])];
  const result = planEvidencePreview(preview([{ id: 'context', kind: 'paragraph', text: '未命中上下文', highlight: false }, { ...table, rows }]), measure);
  assert.ok(result.pages.length >= 4);
  for (let index = 0; index < 100; index++) assert.equal(result.pages.flatMap(page => page.commands).filter(command => command.kind === 'text' && command.text === '污染物' + index).length, 1);
  assert.ok(result.pages.every(page => page.hasHighlight));
  assert.ok(result.pages.flatMap(page => page.commands).filter(command => command.kind === 'text' && command.text === '污染物').length >= result.pages.length);
  const context = planEvidencePreview(preview([{ id: 'context', kind: 'paragraph', text: '未命中上下文', highlight: false }]), measure);
  assert.equal(context.pages[0].hasHighlight, false);
});

test('oversized table cells split safely across pages and wide tables preserve every column', () => {
  const longCell = '非常长的原文单元格'.repeat(1000);
  const split = planEvidencePreview(preview([{ ...table, headerRows: 1, rows: [['列一', '列二'], ['行标识', longCell]] }]), measure);
  assert.ok(split.pages.length > 4);
  const cellText = split.pages.flatMap(page => page.commands).filter(command => command.kind === 'text').map(command => command.text).filter(text => !['列一', '列二', '行标识', table.caption].includes(text)).join('');
  assert.equal(cellText, longCell);
  const columns = Array.from({ length: 23 }, (_, index) => 'COL' + index);
  const wide = planEvidencePreview(preview([{ ...table, rows: [columns, columns.map(value => 'VALUE' + value)] }]), measure);
  const text = wide.pages.flatMap(page => page.commands).filter(command => command.kind === 'text').map(command => command.text).join('');
  for (const column of columns) assert.ok(text.includes('VALUE' + column));
  assert.ok(wide.pages.length >= 4);
});

test('plain text, Word and Markdown use the same text-only controlled layout; links are never loaded', () => {
  const source = '<script>alert(1)</script> ![remote](https://remote.invalid/image) 中文 75';
  for (const format of ['text', 'docx', 'markdown'] as const) {
    const result = planEvidencePreview(preview([{ id: 'p', kind: 'paragraph', text: source, highlight: true }], format), measure);
    assert.equal(result.pages.flatMap(page => page.commands).filter(command => command.kind === 'text').map(command => command.text).join(''), source);
    assert.ok(result.pages[0].hasHighlight);
  }
  assert.deepEqual(wrapPreviewText('中文\nEnglish', 1000, '', measure), ['中文', 'English']);
});

test('PDF source positions require matching body text, page identity and valid normalized geometry', () => {
  assert.equal(matchPdfHighlights(preview([table], 'pdf'), pdf([tableRegion])).length, 1);
  assert.equal(matchPdfHighlights(preview([table], 'pdf'), pdf([tableRegion], 7)).length, 0);
  assert.equal(matchPdfHighlights(preview([table], 'pdf'), pdf([{ ...tableRegion, box: [0, 0, 1, 1] }])).length, 0);
  assert.equal(matchPdfHighlights(preview([table], 'pdf'), pdf([{ ...tableRegion, box: [0.9, 0.1, 0.5, 0.4] }])).length, 0);
  assert.equal(matchPdfHighlights(preview([table], 'pdf'), pdf([{ ...tableRegion, kind: 'text' }])).length, 0);
  assert.equal(matchPdfHighlights(preview([table], 'pdf'), pdf([{ ...tableRegion, text: table.caption! }])).length, 0);
  assert.equal(matchPdfHighlights(preview([table], 'pdf'), pdf([{ ...tableRegion, text: tableRegion.text.replace('15', '55').replace('30', '80') }])).length, 0);
});

test('PDF paragraph matching refuses unrelated paragraphs and short generic snippets', () => {
  const block: EvidencePreviewBlock = { id: 'p', kind: 'paragraph', text: '为准确评价环境空气质量，应按本规范规定的年度有效监测数据统计污染物的日平均浓度。', highlight: true, pageStart: 6, pageEnd: 6 };
  const region = { kind: 'text' as const, text: block.text, box: [0.15, 0.3, 0.7, 0.1] as [number, number, number, number] };
  assert.equal(matchPdfHighlights(preview([block], 'pdf'), pdf([region])).length, 1);
  assert.equal(matchPdfHighlights(preview([block], 'pdf'), pdf([{ ...region, text: '这是一份企业内部的人力资源规章制度，其内容与环境空气质量的评价方法不相关。' }])).length, 0);
  assert.equal(matchPdfHighlights(preview([{ ...block, text: '环境空气质量' }], 'pdf'), pdf([region])).length, 0);
});

test('stored source coordinates take precedence over OCR text and reject other pages or invalid rectangles', () => {
  const box: [number, number, number, number] = [0.12, 0.22, 0.72, 0.5];
  const located = { ...table, sourceLocations: [{ page: 6, box }] };
  // A native PDF may expose only text regions; the saved table provenance is authoritative.
  const result = matchPdfHighlights(preview([located], 'pdf'), pdf([{ ...tableRegion, kind: 'text', text: '完全不同的原页OCR文本' }]));
  assert.equal(result.length, 1);
  assert.deepEqual(result[0].box, box);
  assert.equal(result[0].kind, 'table');
  assert.equal(matchPdfHighlights(preview([located], 'pdf'), pdf([], 7)).length, 0);
  assert.equal(matchPdfHighlights(preview([{ ...table, sourceLocations: [{ page: 6, box: [0.9, 0.2, 0.8, 0.5] }] }], 'pdf'), pdf([])).length, 0);
  assert.equal(matchPdfHighlights(preview([{ ...table, sourceLocations: [{ page: 6, box: [0.9, 0.2, 0.8, 0.5] }] }], 'pdf'), pdf([tableRegion])).length, 0);
  assert.equal(matchPdfHighlights(preview([{ ...located, pageEnd: 7 }], 'pdf'), pdf([tableRegion], 7)).length, 0);
  // Short text is valid when the source parser recorded its exact geometry.
  assert.equal(matchPdfHighlights(preview([{ id: 'short', kind: 'paragraph', text: '75', highlight: true, sourceLocations: [{ page: 6, box }] }], 'pdf'), pdf([])).length, 1);
});

test('table preview preserves original footnotes once after column bands and avoids adjacent note duplication', () => {
  const note = '注：PM2.5的浓度为监测时大气温度和压力下的浓度。';
  const columns = Array.from({ length: 12 }, (_, index) => '列' + index);
  const result = planEvidencePreview(preview([
    { ...table, rows: [columns, columns.map((_, index) => String(index))], notes: [note] },
    { id: 'original-note', kind: 'paragraph', text: note, highlight: false },
    { id: 'context', kind: 'paragraph', text: '独立上下文仍需保留。', highlight: false },
  ]), measure);
  const texts = result.pages.flatMap(page => page.commands).filter(command => command.kind === 'text').map(command => command.text).join('');
  assert.equal(texts.split(note).length - 1, 1);
  assert.ok(texts.includes('独立上下文仍需保留。'));
});


test('long Unicode paragraphs wrap with bounded measurement work and red source highlights', () => {
  const source = '中文😀标准PM2.5'.repeat(1500);
  let calls = 0;
  const lines = wrapPreviewText(source, 1500, '', text => { calls++; return Array.from(text).length * 30; });
  assert.equal(lines.join(''), source);
  assert.ok(lines.every(line => Array.from(line).length <= 50));
  assert.ok(calls < Array.from(source).length / 3, `Expected fewer full-string measurements, received ${calls}`);
  assert.deepEqual(wrapPreviewText('😀中文', 1, '', measure), ['😀', '中', '文']);
  const plan = planEvidencePreview(preview([{ id: 'hit', kind: 'paragraph', text: '命中摘录', highlight: true }]), measure);
  const colors = plan.pages.flatMap(page => page.commands).filter(command => command.kind === 'box').map(command => command.fill);
  assert.ok(colors.includes('rgba(225, 63, 58, 0.13)'));
});
