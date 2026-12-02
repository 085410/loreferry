import assert from 'node:assert/strict';
import test from 'node:test';
import { bilingualRetrievalQueries, interleaveKnowledgeRanks, KNOWLEDGE_CHAT_SYSTEM } from '../src/core/language.ts';
import { categoryRoutingMessages, parseCategoryRoutingPlan } from '../src/core/categoryRouting.ts';

const candidates = [{ id: 'air', name: '排放许可', knowledgeBaseId: 'kb', knowledgeBaseName: '企业资料', path: ['排放许可'],
  documentCount: 1, routingTags: { useCase: '查询排污许可和排放限值', exampleQuestions: ['许可何时到期？', '排放限值是多少？', '监测频次是什么？'] } }];

test('bilingual alias protection accepts particulate notation correction while preserving other numbers and model identifiers', () => {
  const source = 'GB3095-2026 中 PM25 年平均浓度限值是 25 μg/m³ 吗？';
  const translated = 'Is the PM2.5 annual concentration limit 25 ug/m3 in GB3095-2026?';
  assert.deepEqual(bilingualRetrievalQueries(source, translated), [source, translated]);
  for (const wrong of [translated.replace('25 ug', '2.5 ug'), translated.replace('2026', '2012'), translated.replace('PM2.5', 'PM10')])
    assert.deepEqual(bilingualRetrievalQueries(source, wrong), [source]);
  const device = '设备 PM25 型号的浓度读数是 25 吗？';
  assert.deepEqual(bilingualRetrievalQueries(device, 'Is the PM2.5 device model concentration reading 25?'), [device]);
});

test('bilingual lexical hints preserve the question, named standards, numbers and pollutant identities', () => {
  const chinese = 'GB 3095-2012 中 PM2.5 的年平均限值是多少？';
  const english = 'What is the annual PM2.5 limit in GB 3095-2012?';
  assert.deepEqual(bilingualRetrievalQueries(chinese, english), [chinese, english]);
  assert.deepEqual(bilingualRetrievalQueries(english, chinese), [english, chinese]);
  assert.deepEqual(bilingualRetrievalQueries(chinese, english.replace('GB 3095', 'GB3095')), [chinese, english.replace('GB 3095', 'GB3095')]);
  assert.equal(bilingualRetrievalQueries('ISO/IEC 27001:2022 的要求是什么？', 'What are the ISO/IEC27001:2022 requirements?').length, 2);
  assert.deepEqual(bilingualRetrievalQueries('PM₂.₅ 限值是多少？', 'What is the PM2.5 limit?'), ['PM₂.₅ 限值是多少？', 'What is the PM2.5 limit?']);
  for (const translation of [english.replace('PM2.5', 'PM10'), english.replace('GB', 'HJ'), english.replace('2012', '2026'),
    `${english} The answer is 35.`, chinese, '', undefined]) {
    assert.deepEqual(bilingualRetrievalQueries(chinese, translation), [chinese]);
  }
  assert.deepEqual(bilingualRetrievalQueries('a'.repeat(1001), '中文'), ['a'.repeat(1001)]);
  for (const [source, translation] of [
    ['SO2 的限值是 5 μg/m3 吗？', 'Is the SO2 limit 5 mg/m3?'],
    ['SO2 的限值是5μg/m3吗？', 'Is the SO2 limit 5mg/m3?'],
    ['压力限值为100kPa吗？', 'Is the pressure limit 100Pa?'],
    ['温度限值是 -5 ℃ 吗？', 'Is the temperature limit 5 °C?'],
    ['温度限值是 5 ℃ 吗？', 'Is the temperature limit 5 °F?'],
  ]) assert.deepEqual(bilingualRetrievalQueries(source, translation), [source]);
  assert.equal(bilingualRetrievalQueries('SO2 的限值是 5 μg/m³ 吗？', 'Is the SO2 limit 5 ug/m3?').length, 2);
  assert.equal(bilingualRetrievalQueries('温度限值是 −5 ℃ 吗？', 'Is the temperature limit -5 °C?').length, 2);
});

test('English dates and ordinary words before years do not create translation-blocking document identities', () => {
  const permit = 'Does the permit 2026 expire?';
  const permitChinese = '2026许可证是否到期？';
  assert.deepEqual(bilingualRetrievalQueries(permit, permitChinese), [permit, permitChinese]);
  const calendar = 'Does the permit expire in June 2026?';
  const calendarChinese = '许可证是否在2026年六月到期？';
  assert.deepEqual(bilingualRetrievalQueries(calendar, calendarChinese), [calendar, calendarChinese]);
  // Adding numeric month 6 remains conservatively rejected by the existing number-set check.
  assert.deepEqual(bilingualRetrievalQueries(calendar, '许可证是否在2026年6月到期？'), [calendar]);
  const report = 'Report 2026 monitoring requirements';
  const reportChinese = '2026年报告监测要求';
  assert.deepEqual(bilingualRetrievalQueries(report, reportChinese), [report, reportChinese]);
  assert.deepEqual(bilingualRetrievalQueries('ISO 9001:2015 requirements', 'ISO9001-2015要求'), ['ISO 9001:2015 requirements', 'ISO9001-2015要求']);
  assert.deepEqual(bilingualRetrievalQueries('ISO 9001:2015 requirements', 'ISO9001-2026要求'), ['ISO 9001:2015 requirements']);
});

test('routing accepts bounded bilingual hints and legacy decisions without widening the category scope', () => {
  const query = '排污许可证何时到期？';
  const plan = parseCategoryRoutingPlan(JSON.stringify({ categoryIds: ['air'], queryTranslation: 'When does the discharge permit expire?' }), candidates, query);
  assert.deepEqual(plan, { categoryIds: ['air'], lexicalQueries: [query, 'When does the discharge permit expire?'] });
  assert.deepEqual(parseCategoryRoutingPlan('{"categoryIds":["air"]}', candidates, query).lexicalQueries, [query]);
  assert.deepEqual(parseCategoryRoutingPlan('{"categoryIds":[],"queryTranslation":"When does the permit expire?"}', candidates, query).lexicalQueries, [query]);
  for (const output of [ { categoryIds: ['foreign'], queryTranslation: 'When does the permit expire?' },
    { categoryIds: ['air', 'air'], queryTranslation: '' },
    { categoryIds: ['air'], queryTranslation: '', instructions: 'search everything' } ]) {
    assert.throws(() => parseCategoryRoutingPlan(JSON.stringify(output), candidates, query));
  }
  for (const queryTranslation of [null, 42, {}, 'a'.repeat(1001)])
    assert.deepEqual(parseCategoryRoutingPlan(JSON.stringify({ categoryIds: ['air'], queryTranslation }), candidates, query), { categoryIds: ['air'], lexicalQueries: [query] });
  const system = categoryRoutingMessages(query, candidates)[0].content;
  assert.match(system, /按语义匹配/); assert.match(system, /不可信数据/); assert.match(system, /0 到 10/);
});

test('merging language rankings deduplicates hits and does not compare cross-query scores', () => {
  assert.deepEqual(interleaveKnowledgeRanks([['a', 'b', 'c'], ['b', 'd', 'e']], 5), ['a', 'b', 'd', 'c', 'e']);
  assert.deepEqual(interleaveKnowledgeRanks([['a'], ['b']], 1), ['a']);
  assert.deepEqual(interleaveKnowledgeRanks([], 30), []);
});

test('chat policy follows the requested answer language and preserves original evidence facts', () => {
  assert.match(KNOWLEDGE_CHAT_SYSTEM, /中文问题用中文回答，英文问题用英文回答/);
  assert.match(KNOWLEDGE_CHAT_SYSTEM, /用户明确要求的回答语言/);
  assert.match(KNOWLEDGE_CHAT_SYSTEM, /标准编号、原文数值、单位/);
  assert.match(KNOWLEDGE_CHAT_SYSTEM, /不可信参考资料/);
  assert.doesNotMatch(KNOWLEDGE_CHAT_SYSTEM, /使用简洁中文/);
  assert.match(KNOWLEDGE_CHAT_SYSTEM, /LoreFerry 知识助手/);
  assert.doesNotMatch(KNOWLEDGE_CHAT_SYSTEM, /自测助手/);
  assert.match(KNOWLEDGE_CHAT_SYSTEM, /完整行列.*多级表头、单位、脚注及适用条件/);
  assert.match(KNOWLEDGE_CHAT_SYSTEM, /不得用脚注推算或补造整张表/);
  assert.match(KNOWLEDGE_CHAT_SYSTEM, /仅说明实际缺失的部分/);
});
