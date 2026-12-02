/** Adapted independently from RateChat Plus / LibreChat; MIT license in LICENSE.upstream. */
export type KnowledgeRetrievalTurn = {
  text?: string | null;
  isCreatedByUser?: boolean;
};

export type KnowledgeRetrievalQuery = {
  originalQuery: string;
  retrievalQuery: string;
  mode: 'DIRECT' | 'CONTEXTUAL_FOLLOW_UP';
  contextualUserTurnCount: number;
};

export type ExplicitKnowledgeEntity = {
  /** Stable standard/document code without an edition suffix, for example GB3095. */
  key: string;
  /** Compact display label derived from the user's query. */
  label: string;
  /** An explicitly requested publication edition must match exactly. */
  edition?: string;
};

export type ExplicitKnowledgeEntityCoverage = ExplicitKnowledgeEntity & {
  status: 'PRESENT' | 'MISSING';
};

const MAX_CONTEXTUAL_USER_TURNS = 2;
const MAX_CONTEXTUAL_TURN_CHARACTERS = 500;
const STANDALONE_QUESTION =
  /是什么(?:呢)?|指什么|如何|怎么(?:做|使用|配置|实现)|有没有|是否|能否|请(?:介绍|解释|说明|列出|总结|比较)/i;
const FOLLOW_UP_ENDING = /(?:呢|之后|以后|然后)(?:[？?！!。.]*)$/i;
const FOLLOW_UP_EXPRESSION =
  /^(?:那|这个|那个|这些|那些|然后|之后|以后|还有|同样|类似|前者|后者|为什么)(?:呢|又如何|怎么样|怎么回事|还有其他的吗)?[？?！!。.]*$/i;
const OTHER_FOLLOW_UP = /^(?:还有其他的吗|那又如何|这个怎么样|那个怎么样)[？?！!。.]*$/i;
const TABLE_FACT_QUERY =
  /多少|几(?:个|项|种)?|数值|限值|阈值|参数|比例|比率|百分比|日期|期限|平均|分别|对比|比较|是多少|单位|浓度|频次|\b(?:how\s+(?:many|much|long|often)|values?|limits?|thresholds?|rates?|ratios?|percent(?:ages?)?|dates?|deadlines?|expir(?:y|ation|es?)|averages?|means?|medians?|maximum|minimum|concentrations?|frequenc(?:y|ies)|units?|measurements?|temperatures?|durations?|weights?|capacities)\b/i;
const ENGLISH_STOP_WORDS = new Set((
  'a an the and or but of to for from by with without as at on in into onto over under between through ' +
  'is are am was were be been being do does did done have has had having can could may might must shall should will would ' +
  'i me my mine we us our ours you your yours he him his she her hers it its they them their theirs ' +
  'this that these those there here who whom whose which what when where why how whether ' +
  'please tell show give explain describe provide find get let about than then also else more further per each any all some other only such both either neither ' +
  "it's that's they're we're you're isn't aren't wasn't weren't don't doesn't didn't can't couldn't wouldn't shouldn't"
).split(/\s+/));
const ENGLISH_TERM_FORMS: Record<string, string> = {
  limits: 'limit', thresholds: 'threshold', values: 'value', units: 'unit', averages: 'average', means: 'mean',
  concentrations: 'concentration', emissions: 'emission', measurements: 'measurement', frequencies: 'frequency',
  dates: 'date', percentages: 'percent', percentage: 'percent', ratios: 'ratio', rates: 'rate', avg: 'average', avgs: 'average',
};
const ENGLISH_CONTEXT_FIELDS = new Set((
  'annual yearly daily hourly monthly quarterly average mean median maximum minimum upper lower ' +
  'limit threshold value unit concentration emission frequency date expiry expiration duration ' +
  'requirement requirements condition conditions exception exceptions example examples detail details reason reasons ' +
  'difference differences comparison compare summarize summary elaborate continue instead same previous above former latter ' +
  'document report table section process result results number numbers cost costs time times year years long often much many'
).split(/\s+/));
const ENGLISH_NEW_TOPIC = /\b(?:new topic|different topic|another topic|unrelated question|separate question|switch(?:ing)? topics?|change the topic)\b/i;
const ENGLISH_GENERIC_FOLLOW_UP = /^(?:(?:and|also|okay|ok|please)\s*[,;:]?\s*)?(?:why(?: not)?|how so|what else|anything else|then what|what next|go on|continue|tell me more|(?:can|could|would) you (?:please )?(?:elaborate|explain further|give an example)|(?:please )?(?:elaborate|explain further|give (?:me )?an example|provide (?:more )?details)|what (?:caused|does) that(?: mean)?)[?!.]*$/i;
const ENGLISH_ANCHORED_FOLLOW_UP = /^(?:(?:and|also|then)\s*[,;:]?\s*)?(?:(?:what|how)\s+about\s+|(?:what|which|how|why|when|where)\s+(?:(?:if|much|many|long|often)\s+)?(?:(?:is|are|was|were|does|do|did|can|could|would|will|should|has|have)\s+)?|(?:is|are|does|do|did|can|could|would|will|should)\s+|(?:(?:can|could|would)\s+you\s+(?:please\s+)?)?(?:explain|summarize|clarify|compare|expand on)\s+)?(?:it|its|they|their|them|this|that|these|those|the former|the latter)\b/i;
const UNIT_ENTITY = /^(?:m[23]|cm[23]|mm[23]|km[23]|nm3)$/;
const UNIT_DESCRIPTION_WORDS = new Set('g mg ug ng kg m3 l ppm ppb microgram micrograms milligram milligrams cubic metre metres meter meters'.split(' '));
const ENGLISH_NEGATIONS = new Set(['not', 'no', 'never', 'without', 'neither', 'nor']);
const AMBIGUOUS_ENGLISH_ACRONYMS = new Set(['US', 'IT', 'OR']);
const KNOWN_STANDARD_PREFIXES = new Set('GB GBT GBZ GBZT HJ HJT DB DBT ISO IEC ISOIEC EN ENISO ENIEC DIN ASTM BS IS ANSI JIS NF AS NZS ASNZS NY NYT SL JT JTT TB QC YY WS CJ CJJ DL DLT MT SY SH HG HGT QB QBT'.split(' '));
const ENGLISH_CALENDAR_WORDS = new Set('jan january feb february mar march apr april may jun june jul july aug august sep sept september oct october nov november dec december monday tuesday wednesday thursday friday saturday sunday'.split(' '));

function knowledgeEntityMatches(value: string): Array<{ entity: ExplicitKnowledgeEntity; start: number; end: number }> {
  const result: Array<{ entity: ExplicitKnowledgeEntity; start: number; end: number }> = [];
  const pattern = /(?:^|[^A-Za-z0-9])([A-Za-z]{1,8}(?:\s*[/／]\s*[A-Za-z]{1,8})?)([\s_-]*)([0-9]{3,8})(?:[\s_\u2013\u2014:-]+([0-9]{4}))?(?![A-Za-z0-9]|\.\d)/g;
  for (const match of value.matchAll(pattern)) {
    const prefix = compactKnowledgeIdentity(match[1]);
    const digits = match[3], edition = match[4];
    // "June 2026" is a date, while ordinary words in "permit 2026" or
    // "Report 2026" do not turn the year into a requested document identity.
    if (ENGLISH_CALENDAR_WORDS.has(match[1].toLowerCase()) && digits.length === 4) continue;
    if (match[2] && !/[_-]/.test(match[2]) && !KNOWN_STANDARD_PREFIXES.has(prefix) &&
      !/^[A-Z]+(?:\s*[/／]\s*[A-Z]+)?$/.test(match[1])) continue;
    const key = `${prefix}${digits}`;
    result.push({ entity: { key, label: edition ? `${key}-${edition}` : key, ...(edition && { edition }) },
      start: match.index! + match[0].indexOf(match[1]), end: match.index! + match[0].length });
  }
  return result;
}

function normalizeQuery(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** Matching-only aliases; never rewrite source cells, quantities or answer text. */
export function normalizeKnowledgeRetrievalEntities(value: string): string {
  const particulateContext = /颗粒物|空气质量|污染|浓度|(?:日|年|小时)平均|\b(?:particulate|pollutant|concentrations?|annual|daily|hourly|ambient\s+air)\b|[μµu]g\s*\/\s*m[³3]/i.test(value);
  const deviceContext = /型号|设备|仪器|产品|传感器|\b(?:model|device|equipment|product|sensor)\b/i.test(value);
  return value.replace(
    /(?<![A-Za-z\d])pm[\s_-]*[2₂](?:[.．][5₅]|[5₅])(?![A-Za-z\d.])/gi,
    (match) => /[.．]/.test(match) || (particulateContext && !deviceContext) ? 'PM2.5' : match,
  );
}

/** Additional keyword-only cleanup; original questions, routing prompts and source evidence remain unchanged. */
export function normalizeKnowledgeLexicalQuery(text: string): string {
  const original = normalizeQuery(normalizeKnowledgeRetrievalEntities(text));
  const codes = knowledgeEntityMatches(original);
  const normalized = original.replace(/(?<![\p{L}\p{N}])[A-Za-z]+(?:['’][A-Za-z]+)?(?![\p{L}\p{N}])/gu, (word: string, offset: number) => {
    const lower = word.toLowerCase().replace('’', "'");
    if (codes.some(code => offset >= code.start && offset + word.length <= code.end)) return word;
    if (AMBIGUOUS_ENGLISH_ACRONYMS.has(word)) return word;
    if (ENGLISH_NEGATIONS.has(lower) || lower.endsWith("n't") || !ENGLISH_STOP_WORDS.has(lower)) return word;
    // Ambiguous English words can also be units: preserve "5 A", "12 in" and "in/s".
    if (/^(?:a|in)$/i.test(word) && (/\d\s*$/.test(original.slice(0, offset)) || /^\s*[/·⋅^]/.test(original.slice(offset + word.length)))) return word;
    return ' ';
  });
  // An empty Meilisearch query means "all documents". Function-only questions
  // must keep their original text rather than widening the search to everything.
  return /[\p{L}\p{N}]/u.test(normalized) ? normalizeQuery(normalized) : original;
}

function compactKnowledgeIdentity(value: string): string {
  return value
    .normalize('NFKC')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

/**
 * Extracts explicitly named standard/document codes without a model call. The
 * numeric portion must contain at least three digits so pollutant names such as
 * PM2.5 are not mistaken for document identities.
 */
export function extractExplicitKnowledgeEntities(query: string): ExplicitKnowledgeEntity[] {
  const entities = new Map<string, ExplicitKnowledgeEntity>();
  for (const { entity } of knowledgeEntityMatches(query.normalize('NFKC')))
    entities.set(`${entity.key}:${entity.edition ?? ''}`, entity);
  return [...entities.values()];
}

/** Matches an explicit code against an authorized document title or filename. */
export function explicitKnowledgeEntityMatchesText(
  entity: ExplicitKnowledgeEntity,
  value: string,
): boolean {
  const edition = entity.edition ?? entity.label.match(/-(\d{4})$/)?.[1];
  const candidates = extractExplicitKnowledgeEntities(value);
  if (candidates.some((candidate) => candidate.key === entity.key &&
      (edition == null || candidate.edition === edition))) return true;
  if (edition != null) return false;
  return compactKnowledgeIdentity(value).includes(entity.key);
}

/** Multiple editions may coexist in comparison sources; reject only missing requested editions of a mentioned key. */
export function hasConflictingKnowledgeEditions(query: string, source: string): boolean {
  const requested = extractExplicitKnowledgeEntities(query);
  const available = extractExplicitKnowledgeEntities(source);
  return [...new Set(requested.map((entity) => entity.key))].some((key) => {
    const editions = requested.filter((entity) => entity.key === key);
    const candidates = available.filter((entity) => entity.key === key);
    return candidates.length > 0 && !editions.some((entity) =>
      entity.edition == null || candidates.some((candidate) => candidate.edition === entity.edition));
  });
}

/** Builds prompt-safe coverage metadata from the evidence that survived final budgeting. */
export function resolveExplicitKnowledgeEntityCoverage(
  query: string,
  sourceLabels: readonly string[],
): ExplicitKnowledgeEntityCoverage[] {
  return extractExplicitKnowledgeEntities(query).map((entity) => ({
    ...entity,
    status: sourceLabels.some((label) => explicitKnowledgeEntityMatchesText(entity, label))
      ? 'PRESENT'
      : 'MISSING',
  }));
}

function hasIndependentLatinTopic(query: string, priorQueries: readonly string[]): boolean {
  const terms = [...knowledgeTerms(query)].filter(term => /^[a-z]+$/.test(term) && !ENGLISH_CONTEXT_FIELDS.has(term));
  const prior = knowledgeTerms(priorQueries.join(' '));
  return terms.length > 0 && terms.every(term => !prior.has(term));
}

function normalizeKnowledgeText(value: string): string {
  return normalizeKnowledgeRetrievalEntities(value.normalize('NFKC')).replace(/[’‘]/g, "'").replace(/−/g, '-').toLowerCase();
}

/** Canonical matching keys for common environmental units; values are never converted.
 * This bounded catalog is not a general unit parser. In particular, SI prefixes
 * remain distinct (mg != kg, Pa != kPa and mPa != MPa).
 */
export function normalizedKnowledgeUnits(value: string): string[] {
  const normalized = value.normalize('NFKC').replace(/−/g, '-');
  const units = new Set<string>();
  const occupied: Array<{ start: number; end: number }> = [];
  const collect = (pattern: RegExp, key: (match: RegExpMatchArray) => string) => {
    for (const match of normalized.matchAll(pattern)) {
      const start = match.index!, end = start + match[0].length;
      if (occupied.some(span => start < span.end && end > span.start)) continue;
      occupied.push({ start, end }); units.add(key(match));
    }
  };
  const mass = (unit: string) => unit.replace('μ', 'u');
  // Longest forms win: mg/m³ is one unit, not separate mg and m³ claims.
  collect(/(?<![A-Za-z])([μu]g|ng|mg|kg|Mg|g)\s*\/\s*([Nn]?m\s*\^?\s*3|[lL]|kg)(?![A-Za-z0-9])/g,
    match => `${mass(match[1])}/${match[2].replace(/[\s^]/g, '').toLowerCase()}`);
  collect(/(?<![A-Za-z])([μu]g|ng|mg|kg|Mg|g)\s*[·⋅]?\s*([Nn]?m)\s*\^?\s*-\s*3(?![A-Za-z0-9])/g,
    match => `${mass(match[1])}/${match[2].toLowerCase()}3`);
  collect(/\b(micrograms?|milligrams?|kilograms?|grams?)\s+per\s+(cubic\s+met(?:er|re)s?|lit(?:er|re)s?|kilograms?)\b/gi, match => {
    const numerator = /micro/i.test(match[1]) ? 'ug' : /milli/i.test(match[1]) ? 'mg' : /kilo/i.test(match[1]) ? 'kg' : 'g';
    const denominator = /cubic/i.test(match[2]) ? 'm3' : /kilo/i.test(match[2]) ? 'kg' : 'l';
    return `${numerator}/${denominator}`;
  });
  collect(/(微克|毫克|千克|公斤|克)\s*(?:每|\/)\s*(立方米|升|千克|公斤)/g,
    match => `${({ 微克: 'ug', 毫克: 'mg', 千克: 'kg', 公斤: 'kg', 克: 'g' } as Record<string, string>)[match[1]]}/${match[2] === '立方米' ? 'm3' : match[2] === '升' ? 'l' : 'kg'}`);
  for (const [pattern, unit] of [
    [/(?<![A-Za-z])m\s*\/\s*s(?![A-Za-z0-9])/g, 'm/s'],
    [/\bmet(?:er|re)s?\s+per\s+second\b/gi, 'm/s'], [/米\s*(?:每|\/)\s*秒/g, 'm/s'],
    [/°\s*[Cc]|\bcelsius\b|摄氏度/gi, 'degc'], [/°\s*[Ff]|\bfahrenheit\b|华氏度/gi, 'degf'],
    [/%|\bpercent(?:age)?s?\b|百分之|百分比/gi, 'percent'],
    [/(?<![A-Za-z])ppm(?![A-Za-z0-9])/gi, 'ppm'], [/(?<![A-Za-z])ppb(?![A-Za-z0-9])/gi, 'ppb'],
    [/\bsquare\s+met(?:er|re)s?\b|平方米/gi, 'm2'], [/\bcubic\s+met(?:er|re)s?\b|立方米/gi, 'm3'],
    [/\bmegapascals?\b|兆帕/gi, 'MPa'], [/\bkilopascals?\b|千帕/gi, 'kPa'],
    [/\bmillipascals?\b/gi, 'mPa'], [/\bpascals?\b|帕斯卡/gi, 'Pa'],
    [/\bmicrograms?\b|微克/gi, 'ug'], [/\bmilligrams?\b|毫克/gi, 'mg'],
    [/\bkilograms?\b|千克|公斤/gi, 'kg'], [/\bgrams?\b/gi, 'g'],
  ] as const) collect(pattern, () => unit);
  collect(/(?<![A-Za-z/])(?:MPa|mPa|kPa|Pa|[μu]g|ng|mg|kg|Mg|m\s*\^?\s*[23])(?![A-Za-z0-9])/g,
    match => mass(match[0].replace(/[\s^]/g, '')));
  // Short symbols are ambiguous in prose, so require an adjacent quantity.
  collect(/(?<![A-Za-z0-9])[+-]?\d+(?:[.,]\d+)?\s*(g|[lL]|m|s|h|A|K)(?![A-Za-z0-9/])/g,
    match => match[1] === 'L' ? 'l' : match[1]);
  return [...units].sort();
}

function knowledgeUnits(value: string): Set<string> {
  return new Set(normalizedKnowledgeUnits(value));
}

function knowledgeTerms(value: string): Set<string> {
  const normalized = normalizeKnowledgeText(value);
  // Whole words avoid treating the shared first ten letters of unrelated long
  // English words as a match. Function words cannot establish evidence relevance.
  const terms = new Set((normalized.match(/[a-z][a-z0-9]*(?:\.\d+)*(?:'[a-z]+)?|\d{2,}(?:\.\d+)?/g) ?? [])
    .filter(term => !ENGLISH_STOP_WORDS.has(term))
    .map(term => ENGLISH_TERM_FORMS[term] ?? term));
  for (const unit of knowledgeUnits(value)) terms.add(`unit:${unit}`);
  for (const sequence of normalized.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
    for (let index = 0; index < sequence.length - 1; index++) {
      terms.add(sequence.slice(index, index + 2));
    }
  }
  return terms;
}

export function deterministicKnowledgeOverlapScore(seed: string, candidate: string): number {
  const seedTerms = knowledgeTerms(seed);
  const termScore = [...knowledgeTerms(candidate)].reduce((score, term) => {
    if (!seedTerms.has(term)) return score;
    return score + (/[a-z\d]/i.test(term) ? 3 : 1);
  }, 0);
  const compactSeed = seed.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
  const compactCandidate = candidate.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
  const domainPhraseScore = ['1小时平均', '一小时平均', '年平均', '日平均'].reduce(
    (score, phrase) =>
      score + (compactSeed.includes(phrase) && compactCandidate.includes(phrase) ? 6 : 0),
    0,
  );
  const averagingPeriods = [
    /\b(?:annual|yearly)\s+(?:average|mean)\b/i,
    /\b(?:daily|24[ -]hour)\s+(?:average|mean)\b/i,
    /\b(?:hourly|1[ -]hour|one[ -]hour)\s+(?:average|mean)\b/i,
  ];
  const englishPhraseScore = averagingPeriods.reduce((score, phrase) => score + (phrase.test(seed) && phrase.test(candidate) ? 6 : 0), 0);
  return termScore + domainPhraseScore + englishPhraseScore;
}

/**
 * Scores a table's own searchable representation for a fact-oriented query.
 * Exact alphanumeric entities (for example a product code or measurement
 * identifier) are intentionally stronger than generic prose overlap. When the
 * query contains such an entity, a table that does not contain any of them is
 * not a direct match even if it shares generic words such as "average" or
 * "limit" through a nearby section.
 */
export function deterministicDirectTableRelevanceScore(
  query: string,
  tableSearchableText: string,
): number {
  if (!TABLE_FACT_QUERY.test(query) && !knowledgeUnits(query).size) return 0;
  const technicalEntities = (value: string) => new Set((normalizeKnowledgeText(value).match(/\b[a-z][a-z0-9]*(?:\.\d+)*(?![a-z0-9]|\.\d)/g) ?? [])
    .filter(term => /\d/.test(term) && !UNIT_ENTITY.test(term)));
  const entities = [...technicalEntities(queryWithoutExplicitKnowledgeEntities(query))];
  const tableEntities = technicalEntities(tableSearchableText);
  const matchedEntities = entities.filter(entity => tableEntities.has(entity));
  if (entities.length > 0 && matchedEntities.length === 0) return 0;
  const tableStandards = extractExplicitKnowledgeEntities(tableSearchableText);
  for (const requested of extractExplicitKnowledgeEntities(query)) {
    const mentioned = tableStandards.filter(entity => entity.key === requested.key);
    if (requested.edition && mentioned.length && !mentioned.some(entity => entity.edition === requested.edition)) return 0;
  }
  const overlap = deterministicKnowledgeOverlapScore(query, tableSearchableText);
  const entityBonus = matchedEntities.length * 12;
  const units = knowledgeUnits(tableSearchableText);
  const requestedUnits = knowledgeUnits(query);
  if (!entities.length && requestedUnits.size) {
    const subjects = [...knowledgeTerms(query)].filter(term => /^[a-z]+$/.test(term) && !ENGLISH_CONTEXT_FIELDS.has(term) && !UNIT_DESCRIPTION_WORDS.has(term));
    const tableTerms = knowledgeTerms(tableSearchableText);
    if (subjects.length && !subjects.some(term => tableTerms.has(term))) return 0;
  }
  const unitBonus = [...requestedUnits].filter(unit => units.has(unit)).length * 6;
  const score = overlap + entityBonus + unitBonus;
  return score >= 12 ? score : 0;
}

/** A named table topic can establish relevance without a pollutant, product code or numeric question. */
export function resolveKnowledgeTableCaptionIntent(query: string, caption: string): { score: number; wholeTable: boolean } {
  const normalize = (value: string) => normalizeKnowledgeText(value).replace(/[\p{P}\p{S}]/gu, ' ').replace(/\s+/g, ' ').trim();
  const captionTopic = normalize(caption.replace(/^\s*(?:表(?:格)?|table)\s*(?:[A-Z]\s*[.．-]?\s*)?\d+(?:[.．]\d+)*\s*/i, ''));
  const meaningful = (value: string, partial = false) => {
    const chinese = value.match(/\p{Script=Han}/gu)?.length ?? 0;
    const words = value.match(/[a-z][a-z0-9]*/g) ?? [];
    return chinese >= (partial ? 6 : 4) || words.filter(word => !ENGLISH_STOP_WORDS.has(word)).length >= 2;
  };
  if (!meaningful(captionTopic)) return { score: 0, wholeTable: false };
  const compactCaption = captionTopic.replace(/\s/g, '');
  const normalizedQuery = normalize(queryWithoutExplicitKnowledgeEntities(query));
  const fullTitleMatch = /\p{Script=Han}/u.test(captionTopic)
    ? normalizedQuery.replace(/\s/g, '').includes(compactCaption)
    : ` ${normalizedQuery} `.includes(` ${captionTopic} `);
  const fullTitleScore = fullTitleMatch ? 20 + Math.min(40, compactCaption.length) : 0;
  let subject = queryWithoutExplicitKnowledgeEntities(query).trim();
  for (let attempt = 0; attempt < 4; attempt++) {
    subject = subject.replace(/^\s*(?:请|帮我|麻烦|根据|依据|按照|给出|列出|展示|显示|查看|查询|介绍(?:一下)?|解释(?:一下)?|说明(?:一下)?|完整(?:的)?|全部(?:的)?|所有(?:的)?)[\s，,:：]*/i, '')
      .replace(/^\s*(?:(?:please\s+)?(?:show|list|give|display|explain|describe)(?:\s+me)?\s+(?:the\s+)?|(?:what\s+(?:is|are)|tell\s+me\s+about)\s+(?:the\s+)?|(?:the\s+)?(?:full|complete|entire)\s+)/i, '')
      .replace(/(?:的)?(?:完整(?:表格|数据|内容)?|全部(?:数据|内容|行)?|所有(?:数据|行)|表格)?\s*(?:是(?:什么|啥)|有(?:哪些|什么)|是多少|分别是什么)?[?？。！!\s]*$/i, '')
      .replace(/\s+(?:table|in\s+full|full\s+table|all\s+rows|complete\s+table)[?!.\s]*$/i, '').trim();
  }
  subject = normalize(subject);
  if (!meaningful(subject, true) && subject.replace(/\s/g, '') !== compactCaption) return { score: fullTitleScore, wholeTable: false };
  const compactSubject = subject.replace(/\s/g, '');
  // Partial English matches must end on word boundaries, not substrings of
  // longer unrelated words. Chinese has no whitespace-delimited words.
  const matches = /\p{Script=Han}/u.test(subject)
    ? compactCaption.includes(compactSubject)
    : ` ${captionTopic} `.includes(` ${subject} `);
  return { score: Math.max(fullTitleScore, matches ? 16 + Math.min(32, compactSubject.length) : 0), wholeTable: matches };
}

export function deterministicKnowledgeTableCaptionScore(query: string, caption: string): number {
  return resolveKnowledgeTableCaptionIntent(query, caption).score;
}

function queryWithoutExplicitKnowledgeEntities(query: string): string {
  let normalized = query.normalize('NFKC');
  for (const match of knowledgeEntityMatches(normalized).reverse())
    normalized = `${normalized.slice(0, match.start)} ${normalized.slice(match.end)}`;
  return normalized;
}

/**
 * Distinguishes evidence that directly addresses an explicitly named entity
 * from routing-only material that merely contains its document code/title.
 */
export function isDirectExplicitKnowledgeEvidence(input: {
  query: string;
  text: string;
  mode?: 'CHUNK' | 'SECTION' | 'TABLE' | 'FULL_DOCUMENT';
  directTableRelevanceScore?: number;
}): boolean {
  if (input.mode === 'FULL_DOCUMENT') return false;
  if (input.mode === 'TABLE') {
    return (
      (input.directTableRelevanceScore ??
        deterministicDirectTableRelevanceScore(input.query, input.text)) > 0
    );
  }
  return (
    deterministicKnowledgeOverlapScore(
      queryWithoutExplicitKnowledgeEntities(input.query),
      input.text,
    ) >= 8
  );
}

/** Conservative lexical relation check; never invokes an embedding or language model. */
export function hasDeterministicKnowledgeOverlap(seed: string, candidate: string): boolean {
  return deterministicKnowledgeOverlapScore(seed, candidate) >= 2;
}

export function isContextualKnowledgeFollowUp(
  query: string,
  priorUserQueries: readonly string[],
): boolean {
  const normalized = normalizeQuery(query);
  if (!normalized || priorUserQueries.length === 0) return false;
  if (STANDALONE_QUESTION.test(normalized)) return false;
  if (ENGLISH_NEW_TOPIC.test(normalized)) return false;
  const english = normalizeKnowledgeText(normalized).replace(/^please\s+/, '');
  if (english.length <= 240 && !/\p{Script=Han}/u.test(english)) {
    if (ENGLISH_GENERIC_FOLLOW_UP.test(english) || ENGLISH_ANCHORED_FOLLOW_UP.test(english)) return true;
    const terms = [...knowledgeTerms(english)];
    if (terms.length && terms.every(term => ENGLISH_CONTEXT_FIELDS.has(term)) &&
      /^(?:and\b|also\b|then\b|what\b|which\b|how\b|when\b)|\?$/.test(english)) return true;
  }
  if (hasIndependentLatinTopic(normalized, priorUserQueries)) return false;
  const length = Array.from(normalized).length;
  if (OTHER_FOLLOW_UP.test(normalized)) return true;
  if (FOLLOW_UP_EXPRESSION.test(normalized) && length <= 24) return true;
  return FOLLOW_UP_ENDING.test(normalized) && length <= 32;
}

/** Builds a retrieval-only query; the original user message remains unchanged. */
export function buildKnowledgeRetrievalQuery(input: {
  originalQuery: string;
  recentTurns?: readonly KnowledgeRetrievalTurn[];
}): KnowledgeRetrievalQuery {
  const originalQuery = normalizeQuery(input.originalQuery);
  const recentUserQueries: string[] = [];
  const turns = input.recentTurns ?? [];
  for (let index = turns.length - 1; index >= 0; index--) {
    const turn = turns[index];
    if (turn?.isCreatedByUser !== true || typeof turn.text !== 'string') continue;
    const normalized = normalizeQuery(turn.text);
    if (!normalized) continue;
    recentUserQueries.unshift(
      Array.from(normalized).slice(0, MAX_CONTEXTUAL_TURN_CHARACTERS).join(''),
    );
    if (recentUserQueries.length === MAX_CONTEXTUAL_USER_TURNS) break;
  }
  if (!isContextualKnowledgeFollowUp(originalQuery, recentUserQueries)) {
    return {
      originalQuery,
      retrievalQuery: originalQuery,
      mode: 'DIRECT',
      contextualUserTurnCount: 0,
    };
  }
  return {
    originalQuery,
    retrievalQuery: [...recentUserQueries, originalQuery].join('\n'),
    mode: 'CONTEXTUAL_FOLLOW_UP',
    contextualUserTurnCount: recentUserQueries.length,
  };
}
