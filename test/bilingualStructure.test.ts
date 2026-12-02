import assert from 'node:assert/strict';
import test from 'node:test';
import { parseStructuredKnowledge } from '../src/core/structured.ts';
import { createKnowledgeManifest } from '../src/core/manifest.ts';
import type { KnowledgeBlock } from '../src/core/manifest.ts';
import { findRequestedSubtree, knowledgeDateIdentity } from '../src/core/hierarchy.ts';
import { resolveTableEvidence } from '../src/core/table.ts';
import { selectKnowledgeEvidence } from '../src/core/evidence.ts';

async function manifest(markdown: string) {
  return createKnowledgeManifest(await parseStructuredKnowledge(Buffer.from(markdown), 'English-source.md'), {
    tenantId: 'bilingual-owner', knowledgeBaseId: 'bilingual-kb', documentId: 'bilingual-doc', chunkSize: 1000, chunkOverlap: 100,
  });
}

test('English and Chinese chapter references select the same original English subtree', async () => {
  const source = await manifest('# Chapter 2 Emission Control\n\nGeneral requirements.\n\n## 2.1 Measurement\n\nMeasure daily.\n\n# Chapter 3 Water\n\nOther requirements.\n\n## 3.1 Sampling\n\nSample monthly.');
  for (const query of ['Summarize Chapter 2', 'Give a summary of Chapter 2', '总结第二章的要求', 'Overview of Chapter II']) {
    const target = findRequestedSubtree(source, query);
    assert.deepEqual(target?.section.headingPath, ['Chapter 2 Emission Control'], query);
    assert.equal(target?.sectionIds.size, 2);
  }
  assert.ok(source.blocks.some(block => block.text === 'Chapter 2 Emission Control'), 'Source headings remain unchanged');
});

test('section and appendix anchors are conservative and do not turn pollutant decimals into chapter references', async () => {
  const source = await manifest('# Chapter 2 Air\n\nOverview.\n\n## 2.1 Measurements\n\nRequirements.\n\n### 2.1.1 Sampling\n\nDaily sampling.\n\n# Appendix A Calculations\n\nFormulas.\n\n## A.1 Conversion\n\nUnit conversions.\n\n# 2.5 Water limits\n\nDifferent subject.\n\n## Water sampling\n\nMonthly sampling.');
  assert.deepEqual(findRequestedSubtree(source, 'Summarize Section 2.1')?.section.headingPath, ['Chapter 2 Air', '2.1 Measurements']);
  assert.deepEqual(findRequestedSubtree(source, 'Overview of Annex A')?.section.headingPath, ['Appendix A Calculations']);
  assert.deepEqual(findRequestedSubtree(source, '总结附录A')?.section.headingPath, ['Appendix A Calculations']);
  assert.equal(findRequestedSubtree(source, 'Summarize PM2.5 annual emission limits'), undefined);
  assert.equal(findRequestedSubtree(source, 'Give a summary of Table 2.5'), undefined);
  assert.equal(findRequestedSubtree(source, '总结表2.5'), undefined);
  assert.equal(findRequestedSubtree(source, 'Summarize Chapter IIII'), undefined);
});

test('English date queries retain the requested year and reject ambiguous or impossible dates', async () => {
  const source = await manifest('# 2025-10-21\n\nOld progress.\n\n## Old tasks\n\nOld work.\n\n# 2026-10-21\n\nNew progress.\n\n## New tasks\n\nNew work.\n\n# 2026-03-04\n\nSpring report.\n\n## Spring tasks\n\nSpring work.');
  for (const query of ['Summarize 10/21/2026', 'Summarize 21/10/2026', 'Give a summary for October 21, 2026', 'Overview of 21 October 2026', '总结2026年10月21日']) {
    assert.deepEqual(findRequestedSubtree(source, query)?.section.headingPath, ['2026-10-21'], query);
  }
  assert.equal(findRequestedSubtree(source, 'Summarize 03/04/2026'), undefined, 'Ambiguous month/day order cannot select an arbitrary date');
  assert.equal(findRequestedSubtree(source, 'Summarize October 21'), undefined, 'An omitted year cannot choose between two matching years');
  assert.equal(findRequestedSubtree(source, 'Summarize 2026-02-30'), undefined);
  assert.equal(knowledgeDateIdentity('2026-02-30')?.ambiguous, true);
});

function table(rows: string[][], headerRows = 1): KnowledgeBlock {
  return { id: 'table', tableId: 'table', kind: 'table', text: '', sectionId: 'air', sectionPath: ['Air quality'],
    start: 0, end: 0, headerRows, rows };
}

test('natural English table questions preserve entity word boundaries and source values', () => {
  const block = table([['Pollutant', 'Daily average (μg/m³)', 'Annual average (μg/m³)'], ['PM2.5', '75.0', '35.0'], ['SO2', '150', '60']]);
  for (const query of ['What is the annual average (μg/m³) limit for PM2.5?', 'According to ISO14001, what is the PM2.5 annual average (μg/m³) limit?']) {
    const selected = resolveTableEvidence(block, query);
    assert.ok(selected, query);
    assert.deepEqual(selected.rowIndexes, [1]);
    assert.deepEqual(selected.columnIndexes, [0, 2]);
    assert.match(selected.text, /Annual average \(μg\/m³\) = 35\.0/);
    assert.equal(selected.diagnostics.selectionCompleteness, 'COMPLETE');
  }
  assert.deepEqual(block.rows?.[1], ['PM2.5', '75.0', '35.0']);
  const translated = resolveTableEvidence(block, 'PM2.5 年平均限值是多少？ Annual average (μg/m³)');
  assert.deepEqual(translated?.columnIndexes, [0, 2], 'A source-language retrieval expansion can select columns without translating source cells');
});

test('English dated clauses separated by periods resolve the final table group', () => {
  const block = table([['Pollutant', 'Group A', 'Group B'], ['Name', 'Daily average', 'Daily average'], ['PM2.5', '75', '35']], 2);
  for (const text of ['Group A applies from 2020-01-01. Group B applies from 2021-01-01.',
    'Group A is effective from January 1, 2020. Group B is effective from January 1, 2021.',
    'Group A applies from 2020年1月1日；Group B applies from 2021年1月1日。']) {
    const rule: KnowledgeBlock = { id: 'rule', kind: 'paragraph', text, sectionId: 'air', sectionPath: ['Air quality'], start: 0, end: text.length };
    const selected = resolveTableEvidence(block, 'What is the final daily average limit for PM2.5?', [rule]);
    assert.deepEqual(selected?.columnIndexes, [0, 2], text);
    assert.equal(selected?.diagnostics.selectionCompleteness, 'COMPLETE');
    assert.equal(selected?.diagnostics.expansionReason, 'CONTEXTUAL_HEADER_RESOLUTION');
    assert.ok(selected?.text.includes('Group B / Daily average = 35'));
  }
});

test('English unit and standard references do not replace a natural-language table row subject', () => {
  const block = table([['Pollutant', 'Annual limit'], ['benzene', '5'], ['xylene', '20']]);
  for (const query of ['What is the annual limit for benzene in mg/m3?',
    'What is the annual limit for benzene in mg/m³?',
    'According to GB/T 3095-2012, what is the annual limit for benzene in mg/m3?',
    'According to GB3095 and GB30950, what is the annual limit for benzene in mg/m3?']) {
    const selected = resolveTableEvidence(block, query);
    assert.ok(selected, query);
    assert.deepEqual(selected.rowIndexes, [1]);
    assert.ok(selected.text.includes('Annual limit = 5'));
    assert.ok(!selected.text.includes('xylene'));
  }
});

test('ambiguous English numeric dates cannot silently infer a final table phase', () => {
  const block = table([['Pollutant', 'Group A', 'Group B'], ['Name', 'Daily average', 'Daily average'], ['PM2.5', '75', '35']], 2);
  const rule: KnowledgeBlock = { id: 'rule', kind: 'paragraph', text: 'Group A applies from 03/04/2020. Group B applies from 04/05/2021.',
    sectionId: 'air', sectionPath: [], start: 0, end: 0 };
  const selected = resolveTableEvidence(block, 'What is the final daily average limit for PM2.5?', [rule]);
  assert.deepEqual(selected?.columnIndexes, [0, 1, 2]);
  assert.equal(selected?.diagnostics.selectionCompleteness, 'PARTIAL');
  assert.equal(selected?.diagnostics.expansionReason, 'NONE');
});

test('English summary requests retain full-document evidence when its authorized navigation source fits', async () => {
  const source = await manifest('An English report with no source headings.\n\nMonitoring occurs every quarter.');
  const selected = selectKnowledgeEvidence({ manifests: [source], ranks: [],
    query: 'Please give a summary of English-source.md', navigationDocumentIds: [source.documentId],
    tokenBudget: 3000, countTokens: text => text.length, topK: 2 });
  assert.equal(selected.evidence.length, 1);
  assert.equal(selected.evidence[0].mode, 'FULL_DOCUMENT');
  assert.equal(selected.evidence[0].text, source.text);
  assert.ok(selected.tokens <= 3000);
});

test('cross-language large-table chunk fallback keeps multiple retrieved row groups within budget', async () => {
  const rows = Array.from({ length: 100 }, (_, index) => `| Compound ${String(index).padStart(3, '0')} ${'description'.repeat(7)} | ${index} |`);
  const source = await manifest('# Emissions\n\n| Pollutant | Annual limit |\n| --- | --- |\n' + rows.join('\n'));
  const chunks = source.chunks.filter(chunk => chunk.sourceType === 'TABLE');
  assert.ok(chunks.length >= 3);
  const ranks = [chunks[0], chunks.at(-1)!].map((chunk, index) => ({ id: chunk.id, score: 1 - index * 0.1, methods: ['SEMANTIC' as const] }));
  const selected = selectKnowledgeEvidence({ manifests: [source], ranks,
    query: '这些化合物的年度限值是多少？', tokenBudget: 6000, countTokens: text => text.length, topK: 2 });
  assert.deepEqual(selected.evidence.map(item => item.chunkId), [chunks[0].id, chunks.at(-1)!.id]);
  assert.ok(selected.evidence.every(item => item.mode === 'CHUNK'));
  assert.ok(selected.tokens <= 6000);
  assert.ok(selected.evidence[1].text.includes('Compound 099'));
});

test('a complete table extraction still suppresses duplicate row-group evidence', async () => {
  const rows = Array.from({ length: 100 }, (_, index) => `| Compound ${String(index).padStart(3, '0')} ${'description'.repeat(7)} | ${index} |`);
  const source = await manifest('# Emissions\n\n| Pollutant | Annual limit |\n| --- | --- |\n' + rows.join('\n'));
  const chunks = source.chunks.filter(chunk => chunk.sourceType === 'TABLE');
  const selected = selectKnowledgeEvidence({ manifests: [source], ranks: chunks.map(chunk => ({ id: chunk.id, score: 1, methods: ['SEMANTIC' as const] })),
    query: '这些化合物的年度限值是多少？', tokenBudget: 30000, countTokens: text => text.length, topK: 6 });
  assert.equal(selected.evidence.length, 1);
  assert.equal(selected.evidence[0].mode, 'TABLE');
  assert.ok(selected.evidence[0].text.includes('Compound 099'));
  assert.ok(selected.tokens <= 30000);
});
