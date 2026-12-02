import assert from 'node:assert/strict';
import test from 'node:test';
import { RequestError } from '../client/src/api.ts';
import { historicalEvidencePreview, isUnavailableEvidence, MAX_HISTORICAL_EXCERPT_CHARACTERS } from '../client/src/preview-history.ts';
import { planEvidencePreview, PREVIEW_HEIGHT, PREVIEW_WIDTH } from '../client/src/preview-render.ts';
import type { Evidence } from '../src/shared/types.ts';

const evidence: Evidence = {
  id: 'signed-historical-evidence', knowledgeBaseId: 'owner-kb', documentId: 'removed-document',
  revision: 'saved-revision', filename: '旧版标准.pdf', text: '5.3 污染物分析\n污染物浓度为 35 μg/m³。',
  score: 0, scoreType: 'rrf', methods: ['SEMANTIC'], mode: 'CHUNK', sectionPath: ['5.3 污染物分析'], pageStart: 7,
};
const unavailable = new RequestError('证据不存在、版本已更新或不在调用范围内。', 404, 'EVIDENCE_NOT_FOUND');

test('historical layout is allowed only after the metadata endpoint reports missing evidence', () => {
  const preview = historicalEvidencePreview(evidence, unavailable)!;
  assert.equal(preview.documentId, evidence.documentId);
  assert.equal(preview.revision, evidence.revision);
  assert.equal(preview.filename, evidence.filename);
  assert.equal(preview.title, '历史摘录预览');
  assert.equal(preview.format, 'text', 'A PDF citation snapshot must not expose original-page controls');
  assert.equal(preview.sourceText, evidence.text);
  assert.deepEqual(preview.blocks, [{ id: 'historical-excerpt', kind: 'paragraph', text: evidence.text, highlight: true }]);
  for (const field of ['pageStart', 'pageEnd', 'pageCount', 'previewPageStart', 'previewPageEnd']) assert.ok(!(field in preview));
  const layout = planEvidencePreview(preview, value => [...value].length * 30);
  assert.ok(layout.pages.length > 0);
  assert.ok(layout.pages.some(page => page.hasHighlight));
  assert.ok(PREVIEW_WIDTH * PREVIEW_HEIGHT < 4_000_000);
  assert.equal(layout.truncated, false);
  const painted = layout.pages.flatMap(page => page.commands.filter(command => command.kind === 'text').map(command => command.text)).join('');
  assert.equal(painted, evidence.text.replace(/\n/g, ''));
});

test('authorization, network, parser and other missing endpoints never fall back to a saved image', () => {
  const errors: unknown[] = [
    new RequestError('登录失效', 401, 'EVIDENCE_NOT_FOUND'),
    new RequestError('禁止访问', 403, 'EVIDENCE_NOT_FOUND'),
    new RequestError('接口不存在', 404, 'NOT_FOUND'),
    new RequestError('不存在', 404),
    new RequestError('解析暂不可用', 503, 'EVIDENCE_NOT_FOUND'),
    new TypeError('Failed to fetch'),
    new Error('EVIDENCE_NOT_FOUND'),
    { status: 404, code: 'EVIDENCE_NOT_FOUND' },
    undefined,
  ];
  for (const error of errors) {
    assert.equal(isUnavailableEvidence(error), false);
    assert.equal(historicalEvidencePreview(evidence, error), undefined);
  }
  assert.equal(isUnavailableEvidence(unavailable), true);
  for (const text of ['', ' \t\n ']) assert.equal(historicalEvidencePreview({ ...evidence, text }, unavailable), undefined);
});

test('history images are bounded literal saved text without reconstructed source locations or fetched resources', () => {
  const text = '<script>fetch("https://external.invalid/script")</script>\n![外部图片](https://external.invalid/image.png)';
  const preview = historicalEvidencePreview({ ...evidence, text }, unavailable)!;
  const layout = planEvidencePreview(preview, value => [...value].length * 30);
  const painted = layout.pages.flatMap(page => page.commands.filter(command => command.kind === 'text').map(command => command.text)).join('');
  assert.equal(painted, text.replace(/\n/g, ''));
  assert.ok(preview.blocks.every(block => !block.sourceLocations && !block.rows));
  assert.equal(preview.truncated, false);
  const bounded = historicalEvidencePreview({ ...evidence, text: '原'.repeat(MAX_HISTORICAL_EXCERPT_CHARACTERS - 1) + '😀suffix' }, unavailable)!;
  assert.ok(bounded.sourceText.length <= MAX_HISTORICAL_EXCERPT_CHARACTERS);
  assert.equal(bounded.truncated, true);
  assert.doesNotMatch(bounded.sourceText, /[\uD800-\uDBFF]$/);
  assert.ok(bounded.sourceText.length + bounded.blocks.reduce((sum, block) => sum + block.text.length, 0) <= 80_000);
});
