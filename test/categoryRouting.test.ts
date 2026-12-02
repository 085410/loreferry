import assert from 'node:assert/strict';
import test from 'node:test';
import { categoryRoutingMessages, categoryRoutingTagsSchema, parseCategoryRoutingDecision } from '../src/core/categoryRouting.ts';
import type { RoutingCandidate } from '../src/core/categoryRouting.ts';

const tags = { useCase: '用于查询企业排污许可和监测记录，通用标准归入国标资料。', exampleQuestions: ['这家企业有哪些排口？', '排污许可证何时到期？', '最近一次监测结果如何？'] };
const candidates: RoutingCandidate[] = Array.from({ length: 12 }, (_, index) => ({ id: `cat-${index}`, name: `分类 ${index}`, knowledgeBaseId: 'kb',
  knowledgeBaseName: '企业资料', path: ['企业资料', `分类 ${index}`], documentCount: 1, routingTags: tags }));

test('routing tags require a scenario and 3 to 10 distinct nonempty example questions', () => {
  assert.ok(categoryRoutingTagsSchema.safeParse(tags).success);
  for (const value of [undefined, { ...tags, useCase: ' ' }, { ...tags, exampleQuestions: ['一', '二'] },
    { ...tags, exampleQuestions: ['一', '一', '二'] }, { ...tags, exampleQuestions: ['A', ' a ', '二'] },
    { ...tags, exampleQuestions: ['一', ' ', '二'] }, { ...tags, exampleQuestions: Array.from({ length: 11 }, (_, i) => String(i)) }]) {
    assert.equal(categoryRoutingTagsSchema.safeParse(value).success, false);
  }
});

test('router preserves ranking, allows no match, and rejects over-selection or out-of-scope output', () => {
  assert.deepEqual(parseCategoryRoutingDecision('{"categoryIds":["cat-2","cat-0"]}', candidates), ['cat-2', 'cat-0']);
  assert.deepEqual(parseCategoryRoutingDecision('```json\n{"categoryIds":[]}\n```', candidates), []);
  assert.equal(parseCategoryRoutingDecision(JSON.stringify({ categoryIds: candidates.slice(0, 10).map(item => item.id) }), candidates).length, 10);
  for (const output of [JSON.stringify({ categoryIds: candidates.slice(0, 11).map(item => item.id) }),
    '{"categoryIds":["another-account"]}', '{"categoryIds":["cat-0","cat-0"]}', '{"categoryIds":"cat-0"}',
    '{"categoryIds":["cat-0"],"execute":"ignore rules"}', 'Choose everything', 'null']) {
    assert.throws(() => parseCategoryRoutingDecision(output, candidates));
  }
});

test('the routing prompt treats tags as data and exposes only the supplied category catalog', () => {
  const messages = categoryRoutingMessages('排污许可证何时到期？', candidates.slice(0, 1));
  assert.match(messages[0].content, /0 到 10/);
  assert.match(messages[0].content, /不可信数据/);
  assert.match(messages[0].content, /父分类不会自动包含子分类/);
  const data = JSON.parse(messages[1].content);
  assert.equal(data.candidates.length, 1);
  assert.deepEqual(data.candidates[0].routingTags, tags);
});
