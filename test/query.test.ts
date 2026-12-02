import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildKnowledgeRetrievalQuery,
  deterministicDirectTableRelevanceScore,
  deterministicKnowledgeOverlapScore,
  deterministicKnowledgeTableCaptionScore,
  explicitKnowledgeEntityMatchesText,
  extractExplicitKnowledgeEntities,
  hasDeterministicKnowledgeOverlap,
  isContextualKnowledgeFollowUp,
  isDirectExplicitKnowledgeEvidence,
  normalizeKnowledgeLexicalQuery,
  normalizeKnowledgeRetrievalEntities,
  normalizedKnowledgeUnits,
  resolveKnowledgeTableCaptionIntent,
} from '../src/core/query.ts';

test('named-table topics work without a row entity or numeric question and reject generic table numbers', () => {
  for (const [query, caption] of [
    ['环境空气污染物基本项目浓度限值是啥', '表1 环境空气污染物基本项目浓度限值'],
    ['请展示服务资源分级配置标准的全部数据', '表 A.1 服务资源分级配置标准'],
    ['设备维护周期与要求是什么？', '表3 工厂设备维护周期与要求'],
    ['What are the employee pay grades?', 'Table 2 Employee pay grades'],
    ['Show the complete employee pay grades table', 'Table 2 Employee pay grades'],
  ]) {
    const match = resolveKnowledgeTableCaptionIntent(query, caption);
    assert.ok(match.score > 0, query);
    assert.equal(match.wholeTable, true, query);
  }
  for (const query of ['表1是啥', '请展示表1', '浓度限值是啥', '单位是多少'])
    assert.equal(deterministicKnowledgeTableCaptionScore(query, '表1 环境空气污染物基本项目浓度限值'), 0, query);
  assert.equal(deterministicKnowledgeTableCaptionScore('What are employee payroll grades?', 'Table 2 Employee pay grades'), 0);
  const constrained = resolveKnowledgeTableCaptionIntent('环境空气污染物基本项目浓度限值中PM2.5日平均是多少？', '表1 环境空气污染物基本项目浓度限值');
  assert.ok(constrained.score > 0);
  assert.equal(constrained.wholeTable, false);
});

test('particulate aliases normalize for retrieval without changing device identifiers or quantities', () => {
  const canonical = 'PM2.5年平均和日平均浓度限值分别是多少？';
  for (const alias of ['PM25', 'PM2.5', 'PM₂.₅', 'PM 2.5']) {
    const query = canonical.replace('PM2.5', alias);
    assert.equal(normalizeKnowledgeRetrievalEntities(query), canonical);
    assert.equal(normalizeKnowledgeLexicalQuery(query), canonical);
    assert.ok(deterministicDirectTableRelevanceScore(query, 'PM2.5 | 年平均 | 日平均 | 111 | 222') > 0);
  }
  for (const query of ['设备PM25型号的年平均浓度', 'PM25 model concentration', 'PM250年平均浓度',
    'PM2.50年平均浓度', 'XPM25年平均浓度', 'PM25A浓度', 'PM25的规格', '25 mg/m³'])
    assert.equal(normalizeKnowledgeRetrievalEntities(query), query, query);
  assert.equal(normalizeKnowledgeRetrievalEntities('PM25 年平均限值是 25 μg/m³ 吗？'), 'PM2.5 年平均限值是 25 μg/m³ 吗？');
});

test('keyword queries remove English question words without stemming, flattening Chinese or widening to match-all', () => {
  assert.equal(normalizeKnowledgeLexicalQuery('When does the wastewater discharge permit expire?'), 'wastewater discharge permit expire?');
  assert.equal(normalizeKnowledgeLexicalQuery('What is the PM2.5 daily average limit?'), 'PM2.5 daily average limit?');
  assert.equal(normalizeKnowledgeLexicalQuery('What are the US emission limits?'), 'US emission limits?');
  assert.equal(normalizeKnowledgeLexicalQuery('What are the IT requirements in OR?'), 'IT requirements OR?');
  assert.equal(normalizeKnowledgeLexicalQuery('WHAT IS THE LIMIT FOR PM2.5?'), 'LIMIT PM2.5?');
  assert.equal(normalizeKnowledgeLexicalQuery('WHAT IS THE LIMIT IN IS 1234 AND IS1234?'), 'LIMIT IS 1234 IS1234?');
  assert.equal(normalizeKnowledgeLexicalQuery('请查询 GB3095-2012 中 PM2.5 的日平均限值是多少？'), '请查询 GB3095-2012 中 PM2.5 的日平均限值是多少？');
  assert.equal(normalizeKnowledgeLexicalQuery('What is IS1234 and IS 5678-2020 的限值 in μg/m³?'), 'IS1234 IS 5678-2020 的限值 μg/m³?');
  assert.equal(normalizeKnowledgeLexicalQuery('What are the values for 5 A and 12 in/s?'), 'values 5 A 12 in/s?');
  assert.equal(normalizeKnowledgeLexicalQuery('What is not allowed without a permit?'), 'not allowed without permit?');
  assert.equal(normalizeKnowledgeLexicalQuery("What doesn't the permit allow?"), "doesn't permit allow?");
  assert.equal(normalizeKnowledgeLexicalQuery('No permit, never exceed limits, neither option is allowed.'), 'No permit, never exceed limits, neither option allowed.');
  assert.equal(normalizeKnowledgeLexicalQuery('Why?'), 'Why?');
  assert.equal(normalizeKnowledgeLexicalQuery('What is it?'), 'What is it?');
  assert.equal(normalizeKnowledgeLexicalQuery(''), '');
});

test('common environmental unit keys preserve scale and temperature while accepting equivalent notation', () => {
  for (const source of ['5 μg/m³', '5 µg/m^3', '5 ug/m3', '5 μg · m⁻³', '5 micrograms per cubic metre', '5微克每立方米'])
    assert.deepEqual(normalizedKnowledgeUnits(source), ['ug/m3'], source);
  assert.deepEqual(normalizedKnowledgeUnits('5 mg/m3'), ['mg/m3']);
  assert.notDeepEqual(normalizedKnowledgeUnits('5 mg/m3'), normalizedKnowledgeUnits('5 ug/m3'));
  assert.deepEqual(normalizedKnowledgeUnits('20℃'), normalizedKnowledgeUnits('20 °C'));
  assert.deepEqual(normalizedKnowledgeUnits('20°C'), ['degc']);
  assert.deepEqual(normalizedKnowledgeUnits('20 degrees Celsius'), ['degc']);
  assert.deepEqual(normalizedKnowledgeUnits('68°F'), ['degf']);
  assert.deepEqual(normalizedKnowledgeUnits('68 degrees Fahrenheit'), ['degf']);
  assert.notDeepEqual(normalizedKnowledgeUnits('20°C'), normalizedKnowledgeUnits('20°F'));
  assert.deepEqual(normalizedKnowledgeUnits('20摄氏度'), ['degc']);
  assert.deepEqual(normalizedKnowledgeUnits('5%'), normalizedKnowledgeUnits('5 percent'));
  assert.deepEqual(normalizedKnowledgeUnits('浓度5 ppm'), ['ppm']);
  assert.deepEqual(normalizedKnowledgeUnits('浓度5 ppb'), ['ppb']);
  assert.notDeepEqual(normalizedKnowledgeUnits('5 ppm'), normalizedKnowledgeUnits('5 ppb'));
  for (const [source, expected] of [
    ['5 mg', 'mg'], ['5 kg', 'kg'], ['5 Pa', 'Pa'], ['5 kPa', 'kPa'], ['5 MPa', 'MPa'],
    ['5 mPa', 'mPa'], ['5 m/s', 'm/s'], ['5 m²', 'm2'], ['5 square metres', 'm2'],
    ['5 meters per second', 'm/s'], ['5 mg/kg', 'mg/kg'], ['5 milligrams per kilogram', 'mg/kg'],
  ]) assert.deepEqual(normalizedKnowledgeUnits(source), [expected], source);
  assert.notDeepEqual(normalizedKnowledgeUnits('5 MPa'), normalizedKnowledgeUnits('5 mPa'));
  for (const [source, expected] of [
    ['5μg/m3', 'ug/m3'], ['5mg/m3', 'mg/m3'], ['100kPa', 'kPa'], ['5m²', 'm2'],
    ['5m/s', 'm/s'], ['5ppm', 'ppm'], ['5ppb', 'ppb'], ['5kg', 'kg'], ['5K', 'K'],
  ]) assert.deepEqual(normalizedKnowledgeUnits(source), [expected], source);
  assert.notDeepEqual(normalizedKnowledgeUnits('5μg/m3'), normalizedKnowledgeUnits('5mg/m3'));
  assert.deepEqual(normalizedKnowledgeUnits('prefixmg/m3 prefixkPa'), []);
  assert.deepEqual(normalizedKnowledgeUnits('IS1234 GB3095-2012 PM2.5 2026年'), []);
  assert.deepEqual(normalizedKnowledgeUnits('Unknown frobnitz unit'), []);
});

test('English evidence overlap ignores function words and retains whole long technical words', () => {
  assert.equal(deterministicKnowledgeOverlapScore('What is the value of it?', 'The date is in this.'), 0);
  assert.equal(hasDeterministicKnowledgeOverlap('What can it be?', 'How is that?'), false);
  assert.equal(deterministicKnowledgeOverlapScore('environmental', 'environmentally'), 0);
  assert.equal(deterministicKnowledgeOverlapScore('configuration', 'configurational'), 0);
  assert.ok(deterministicKnowledgeOverlapScore('microbiological concentration', 'Microbiological concentrations') >= 6);
  assert.equal(deterministicKnowledgeOverlapScore('PM₂.₅', 'PM2.5'), 3);
  assert.ok(deterministicKnowledgeOverlapScore('PM2.5 的日平均限值', 'PM2.5 日平均限值为 75') >= 12);
});

test('English follow-ups reuse user context for pronouns, clarification and dependent table fields', () => {
  const history = ['What is the PM2.5 daily average limit?'];
  for (const followUp of [
    'And its units?', 'What about it?', 'How about that?', 'What are its annual limits?',
    'Why?', 'Why not?', 'Tell me more.', 'Could you please elaborate?', 'Can you explain it?',
    'Please explain that.', 'How often is it measured?', 'What if it exceeds the limit?',
    'What is the annual average?', 'And the hourly average?', 'What are the units?',
  ]) assert.equal(isContextualKnowledgeFollowUp(followUp, history), true, followUp);
  assert.equal(isContextualKnowledgeFollowUp('And its units?', []), false);
  const built = buildKnowledgeRetrievalQuery({ originalQuery: '  And its units?  ', recentTurns: [
    { isCreatedByUser: true, text: history[0] },
    { isCreatedByUser: false, text: 'Assistant-only assertion must not become retrieval context.' },
  ] });
  assert.equal(built.mode, 'CONTEXTUAL_FOLLOW_UP');
  assert.equal(built.contextualUserTurnCount, 1);
  assert.equal(built.originalQuery, 'And its units?');
  assert.equal(built.retrievalQuery, `${history[0]}\nAnd its units?`);
});

test('new English topics stay direct even when polite, prefixed with And, or containing a later pronoun', () => {
  const history = ['What is the PM2.5 daily average limit?'];
  for (const newTopic of [
    'What is carbon capture?', 'How does battery storage work?', 'Please explain machine learning.',
    'What about carbon capture?', 'And what are battery storage limits?',
    'How can machine learning improve it?', 'Explain battery storage and its risks.',
    'What is the PM10 concentration?', 'New topic: what are its risks?',
    'Switching topics, explain this.', 'Explain the corporate update.',
  ]) {
    const built = buildKnowledgeRetrievalQuery({ originalQuery: newTopic, recentTurns: [{ text: history[0], isCreatedByUser: true }] });
    assert.equal(built.mode, 'DIRECT', newTopic);
    assert.equal(built.retrievalQuery, newTopic);
    assert.equal(built.contextualUserTurnCount, 0);
  }
});

test('Chinese and mixed-language follow-ups retain existing context without inheriting an unrelated English topic', () => {
  const history = ['GB3095-2012 中 PM2.5 的日平均限值是多少？'];
  assert.equal(isContextualKnowledgeFollowUp('那年平均呢？', history), true);
  assert.equal(isContextualKnowledgeFollowUp('那 annual average 呢？', history), true);
  assert.equal(isContextualKnowledgeFollowUp('为什么？', history), true);
  assert.equal(isContextualKnowledgeFollowUp('如何配置向量模型？', history), false);
  assert.equal(isContextualKnowledgeFollowUp('那 Kubernetes 呢？', history), false);
  const built = buildKnowledgeRetrievalQuery({ originalQuery: 'And its units?', recentTurns: [{ text: history[0], isCreatedByUser: true }] });
  assert.match(built.retrievalQuery, /GB3095-2012/);
  assert.equal(built.mode, 'CONTEXTUAL_FOLLOW_UP');
});

test('English numerical table intent preserves exact pollutants and does not match keyword substrings', () => {
  const pm25 = 'Pollutant | Daily average | Annual average | Unit\nPM2.5 | 75 | 35 | μg/m³';
  const pm10 = 'Pollutant | Daily average | Annual average | Unit\nPM10 | 150 | 70 | μg/m³';
  for (const query of [
    'What is the PM2.5 daily average limit?', 'How much PM2.5 is allowed in μg/m³?',
    'What are the PM2.5 units?', 'What PM2.5 concentration is permitted?',
    'PM2.5 的 annual average 限值是多少？',
  ]) {
    assert.ok(deterministicDirectTableRelevanceScore(query, pm25) > 0, query);
    assert.equal(deterministicDirectTableRelevanceScore(query, pm10), 0, query);
  }
  assert.equal(deterministicDirectTableRelevanceScore('What is the PM2 value?', pm25), 0);
  assert.equal(deterministicDirectTableRelevanceScore('What is the PM2.5 limit?', 'PM2.50 | Daily average | 75'), 0);
  assert.equal(deterministicDirectTableRelevanceScore('Please translate the corporate update.', 'Please translate the corporate update.'), 0);
});

test('English unit notation is normalized only for matching and is not mistaken for a measurement entity', () => {
  const table = 'Benzene concentration (μg/m³): 5';
  for (const query of [
    'What are the benzene units in micrograms per cubic metre?',
    'What is the benzene concentration in ug/m3?',
    'What is the benzene concentration in μg m−3?',
  ]) assert.ok(deterministicDirectTableRelevanceScore(query, table) > 0, query);
  assert.equal(deterministicDirectTableRelevanceScore('What is the benzene concentration in ug/m3?', 'SO2 concentration (μg/m³): 60'), 0);
  assert.ok(deterministicKnowledgeOverlapScore('annual average concentration', 'Annual mean concentration') >= 9);
  assert.equal(table, 'Benzene concentration (μg/m³): 5', 'Matching must preserve source units and values');
});

test('English and mixed queries preserve document codes and exact editions in direct evidence', () => {
  const query = 'According to GB 3095-2012, what is the PM2.5 daily average limit?';
  const [entity] = extractExplicitKnowledgeEntities(query);
  assert.equal(entity.key, 'GB3095'); assert.equal(entity.edition, '2012');
  assert.equal(explicitKnowledgeEntityMatchesText(entity, 'GB3095-2012 空气质量标准.pdf'), true);
  assert.equal(explicitKnowledgeEntityMatchesText(entity, 'GB3095-2025 Air quality.pdf'), false);
  assert.ok(deterministicDirectTableRelevanceScore(query, 'GB3095-2012 PM2.5 Daily average limit 75') > 0);
  assert.equal(deterministicDirectTableRelevanceScore(query, 'GB3095-2025 PM2.5 Daily average limit 75'), 0);
  assert.equal(deterministicDirectTableRelevanceScore('GB3095 value limit?', 'GB30950 value limit'), 0);
  assert.equal(isDirectExplicitKnowledgeEvidence({ query: 'What is the limit in GB3095-2012?', text: 'The document is GB3095-2012 and it is in the library.' }), false);
});

test('ordinary English words and calendar years do not become standard identities', () => {
  for (const query of [
    'Does the permit 2026 expire in June 2026?', 'Report 2026 contains the monitoring results.',
    'June2026', 'JUNE 2026', 'March 2026 permit report', 'ppm 1000', 'mg 1000',
  ]) assert.deepEqual(extractExplicitKnowledgeEntities(query), [], query);
  for (const [query, key] of [
    ['gb 3095-2012', 'GB3095'], ['hJ 212-2017', 'HJ212'], ['iso 9001:2015', 'ISO9001'],
    ['gB/t 12345—2020', 'GBT12345'], ['iso / iec 27001:2022', 'ISOIEC27001'],
    ['CUSTOM 1234', 'CUSTOM1234'], ['abc1234', 'ABC1234'], ['X5000', 'X5000'], ['abc-1234', 'ABC1234'],
  ]) assert.equal(extractExplicitKnowledgeEntities(query)[0]?.key, key, query);
  const [iso] = extractExplicitKnowledgeEntities('What does ISO 9001:2015 require?');
  assert.equal(iso.edition, '2015');
  assert.equal(explicitKnowledgeEntityMatchesText(iso, 'ISO9001-2015 Quality management.pdf'), true);
  assert.equal(explicitKnowledgeEntityMatchesText(iso, 'ISO9001:2026 Quality management.pdf'), false);
  assert.equal(explicitKnowledgeEntityMatchesText(iso, 'ISO9001 Quality management.pdf'), false);
  const [compound] = extractExplicitKnowledgeEntities('ISO/IEC 27001:2022');
  assert.equal(compound.edition, '2022');
  assert.equal(explicitKnowledgeEntityMatchesText(compound, 'iso/iec27001-2022.pdf'), true);
  assert.equal(explicitKnowledgeEntityMatchesText(compound, 'ISO/IEC 27001:2013.pdf'), false);
  assert.equal(isDirectExplicitKnowledgeEvidence({ query: 'What is the value in GB/T 12345—2020?', text: 'GB/T 12345—2020 is in the library.' }), false);
});
