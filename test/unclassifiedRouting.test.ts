import assert from 'node:assert/strict';
import test from 'node:test';
import { categoryRoutingMessages, parseCategoryRoutingDecision, parseCategoryRoutingPlan, partitionRoutingDocumentGroups } from '../src/core/categoryRouting.ts';
import type { RoutingCandidate, RoutingUnclassifiedDirectory } from '../src/core/categoryRouting.ts';

const tags = { useCase: '企业排放与监测资料', exampleQuestions: ['监测哪些指标？', '多久监测一次？', '许可何时到期？'] };
const candidates: RoutingCandidate[] = Array.from({ length: 12 }, (_, index) => ({ id: `category-${index}`, knowledgeBaseId: 'kb-a',
  knowledgeBaseName: '企业知识库', name: `分类${index}`, path: [`分类${index}`], routingTags: tags, documentCount: 1 }));
const defaults: RoutingUnclassifiedDirectory[] = [{ knowledgeBaseId: 'kb-a', knowledgeBaseName: '企业知识库',
  knowledgeBaseDescription: '企业许可和监测文件', name: '未分类', automatic: true, documentCount: 4 }];

test('null, missing and cross-knowledge-base category references belong to the same system directory', () => {
  const groups = [
    { knowledgeBaseId: 'kb-a', categoryId: 'category-a', documentCount: 1 },
    { knowledgeBaseId: 'kb-a', categoryId: null, documentCount: 2 },
    { knowledgeBaseId: 'kb-a', categoryId: 'deleted-category', documentCount: 3 },
    { knowledgeBaseId: 'kb-a', categoryId: 'category-b', documentCount: 4 },
    { knowledgeBaseId: 'kb-b', categoryId: 'category-b', documentCount: 5 },
  ];
  const result = partitionRoutingDocumentGroups(groups, [{ id: 'category-a', knowledgeBaseId: 'kb-a' }, { id: 'category-b', knowledgeBaseId: 'kb-b' }]);
  assert.deepEqual(result.classified.map(group => group.documentCount), [1, 5]);
  assert.deepEqual(result.unclassified.map(group => group.documentCount), [2, 3, 4]);
  // An existing category with missing routing tags is still a normal category:
  // metadata validation may fail, but it must not silently join the default files.
  assert.equal(result.unclassified.some(group => group.categoryId === 'category-a'), false);
});

test('the system default catalog provides KB context without consuming the ten category slots', () => {
  const messages = categoryRoutingMessages('企业监测频次如何规定？', candidates, defaults);
  const data = JSON.parse(messages[1].content);
  assert.deepEqual(data.unclassifiedDirectories, defaults);
  assert.equal(data.unclassifiedDirectories[0].id, undefined);
  assert.equal(data.unclassifiedDirectories[0].knowledgeBaseDescription, '企业许可和监测文件');
  assert.match(messages[0].content, /不占 10 个正常分类/);
  assert.match(messages[0].content, /无需你选择/);
  const selected = candidates.slice(0, 10).map(category => category.id);
  assert.equal(parseCategoryRoutingPlan(JSON.stringify({ categoryIds: selected }), candidates, '监测', defaults).categoryIds.length, 10);
  assert.throws(() => parseCategoryRoutingDecision(JSON.stringify({ categoryIds: candidates.slice(0, 11).map(category => category.id) }), candidates));
  for (const id of ['kb-a', '未分类', 'unclassified']) assert.throws(() => parseCategoryRoutingDecision(JSON.stringify({ categoryIds: [id] }), candidates));
});

test('default-only catalogs may supply a faithful translation with an empty normal selection', () => {
  const query = '企业监测频次如何规定？';
  const translation = 'What is the enterprise monitoring frequency?';
  const messages = categoryRoutingMessages(query, [], defaults);
  assert.deepEqual(JSON.parse(messages[1].content).candidates, []);
  const plan = parseCategoryRoutingPlan(JSON.stringify({ categoryIds: [], queryTranslation: translation }), [], query, defaults);
  assert.deepEqual(plan.categoryIds, []);
  assert.deepEqual(plan.lexicalQueries, [query, translation]);
  assert.deepEqual(parseCategoryRoutingPlan(JSON.stringify({ categoryIds: [], queryTranslation: translation }), [], query).lexicalQueries, [query]);
});

test('default inclusion cannot authorize malformed or out-of-catalog normal selections', () => {
  for (const value of ['not JSON', JSON.stringify({ categoryIds: ['foreign-category'] }),
    JSON.stringify({ categoryIds: ['category-0', 'category-0'] }), JSON.stringify({ categoryIds: [], execute: 'all knowledge bases' })]) {
    assert.throws(() => parseCategoryRoutingPlan(value, candidates, '监测', defaults));
  }
  const query = 'PM2.5 年平均限值为 35 μg/m³ 吗？';
  const unsafe = parseCategoryRoutingPlan(JSON.stringify({ categoryIds: [], queryTranslation: 'Is the PM2.5 annual limit 75 μg/m³?' }), [], query, defaults);
  assert.deepEqual(unsafe.lexicalQueries, [query]);
});
