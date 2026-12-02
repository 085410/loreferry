/** Adapted independently from RateChat Plus / LibreChat; MIT license in LICENSE.upstream. */
import type { KnowledgeManifest, KnowledgeSection } from './manifest.ts';
import { buildKnowledgeSections } from './manifest.ts';

const compact = (value: string) => value.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');

export type KnowledgeDateIdentity = { year?: number; month: number; day: number; ambiguous?: boolean };
const ambiguousDate = (): KnowledgeDateIdentity => ({ month: 0, day: 0, ambiguous: true });

/** Explicit source dates only; ambiguous numeric dates never choose a subtree or a table phase. */
export function knowledgeDateIdentity(value: string): KnowledgeDateIdentity | undefined {
  const dates: KnowledgeDateIdentity[] = [];
  const add = (year: number | undefined, month: number, day: number) => {
    const date = new Date(Date.UTC(year ?? 2000, month - 1, day));
    if (month < 1 || month > 12 || day < 1 || day > 31 || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day)
      dates.push(ambiguousDate());
    else dates.push({ ...(year !== undefined && { year }), month, day });
  };
  for (const match of value.matchAll(/\b(\d{4})\s*(?:年|[-/.])\s*(\d{1,2})\s*(?:月|[-/.])\s*(\d{1,2})(?:日|号)?/g))
    add(Number(match[1]), Number(match[2]), Number(match[3]));
  for (const match of value.matchAll(/\b(\d{1,2})\s*[/.-]\s*(\d{1,2})\s*[/.-]\s*(\d{4})\b/g)) {
    const first = Number(match[1]), second = Number(match[2]);
    if (first <= 12 && second <= 12 && first !== second) dates.push(ambiguousDate());
    else add(Number(match[3]), first > 12 ? second : first, first > 12 ? first : second);
  }
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const monthPattern = '(January|February|March|April|May|June|July|August|September|October|November|December|Jan\\.?|Feb\\.?|Mar\\.?|Apr\\.?|Jun\\.?|Jul\\.?|Aug\\.?|Sep\\.?|Sept\\.?|Oct\\.?|Nov\\.?|Dec\\.?)';
  for (const match of value.matchAll(new RegExp(`\\b${monthPattern}\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b`, 'gi')))
    add(match[3] ? Number(match[3]) : undefined, months.indexOf(match[1].slice(0, 3).toLowerCase()) + 1, Number(match[2]));
  for (const match of value.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${monthPattern}(?:,?\\s+(\\d{4}))?\\b`, 'gi')))
    add(match[3] ? Number(match[3]) : undefined, months.indexOf(match[2].slice(0, 3).toLowerCase()) + 1, Number(match[1]));
  if (!dates.length) {
    const match = /(?:^|[^\d])(\d{1,2})\s*([月/-])\s*(\d{1,2})(?:日|号)?(?![\d/-])/.exec(value);
    if (match) {
      const first = Number(match[1]), second = Number(match[3]);
      if (match[2] !== '月' && first <= 12 && second <= 12 && first !== second) dates.push(ambiguousDate());
      else add(undefined, first > 12 ? second : first, first > 12 ? first : second);
    }
  }
  if (!dates.length) return undefined;
  const unique = new Map(dates.map(date => [JSON.stringify(date), date]));
  return unique.size === 1 ? [...unique.values()][0] : ambiguousDate();
}

type ChapterIdentity = { kind: 'chapter' | 'section' | 'appendix' | 'numbered'; number: string };
function chapterIdentity(value: string, heading = false): ChapterIdentity | undefined {
  const english = /\b(chapter|section|clause|article|appendix|annex)\s+([A-Z](?:\.\d+)+|\d+(?:\.\d+)*|[IVXLCDM]+|[A-Z])\b/i.exec(value);
  if (english) {
    const kind = /chapter/i.test(english[1]) ? 'chapter' : /appendix|annex/i.test(english[1]) ? 'appendix' : 'section';
    let number = english[2].toUpperCase();
    if (kind !== 'appendix' && /^[IVXLCDM]+$/.test(number)) {
      const roman: Record<string, number> = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
      if (!/^(?=.)M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})$/.test(number)) return undefined;
      number = String([...number].reduce((sum, digit, index, all) => sum + (roman[digit] < (roman[all[index + 1]] ?? 0) ? -roman[digit] : roman[digit]), 0));
    }
    return { kind, number };
  }
  const appendix = /附录\s*([A-Z](?:\.\d+)*|\d+(?:\.\d+)*)/i.exec(value);
  if (appendix) return { kind: 'appendix', number: appendix[1].toUpperCase() };
  const chapter = value.match(/第([一二三四五六七八九十百零〇两\d]+)(章|节|条)/);
  if (!chapter) {
    if (!heading && /\b(?:table|figure|fig\.?|equation|eq\.?|page|version)\s+\d+(?:\.\d+)*|(?:表|图|公式|页|版本)\s*\d+(?:\.\d+)*/i.test(value)) return undefined;
    const numbered = heading
      ? /^\s*(\d+(?:\.\d+)*)(?:[.)]?(?:\s+|$))/.exec(value)
      : /(?:^|[^A-Za-z0-9.])(\d+(?:\.\d+)+)(?![A-Za-z0-9.])/.exec(value);
    return numbered ? { kind: 'numbered', number: numbered[1] } : undefined;
  }
  const digits: { [digit: string]: number } = {
    一: 1,
    二: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    七: 7,
    八: 8,
    九: 9,
    两: 2,
    零: 0,
    〇: 0,
  };
  const kind = chapter[2] === '章' ? 'chapter' : 'section';
  if (/^\d+$/.test(chapter[1])) return { kind, number: String(Number(chapter[1])) };
  let valueNumber = 0;
  let digit = 0;
  for (const char of chapter[1]) {
    if (char === '十' || char === '百') {
      valueNumber += (digit || 1) * (char === '十' ? 10 : 100);
      digit = 0;
    } else digit = digits[char] ?? 0;
  }
  return { kind, number: String(valueNumber + digit) };
}

function headingMatch(query: string, heading: string): number {
  const queryDate = knowledgeDateIdentity(query);
  if (queryDate) {
    const headingDate = knowledgeDateIdentity(heading);
    return !queryDate.ambiguous && headingDate && !headingDate.ambiguous &&
      queryDate.month === headingDate.month &&
      queryDate.day === headingDate.day &&
      (queryDate.year == null || queryDate.year === headingDate.year)
      ? 100
      : 0;
  }
  const queryChapter = chapterIdentity(query);
  if (queryChapter) {
    const headingChapter = chapterIdentity(heading, true);
    return headingChapter && queryChapter.number === headingChapter.number &&
      (queryChapter.kind === headingChapter.kind || queryChapter.kind === 'numbered' || headingChapter.kind === 'numbered') ? 100 : 0;
  }
  const normalizedHeading = compact(heading);
  return normalizedHeading.length >= 3 && compact(query).includes(normalizedHeading)
    ? 20 + normalizedHeading.length
    : 0;
}

/** Original headings identify a broad request; ranked body hits supply semantic recall. */
export function hasExplicitKnowledgeChapterReference(query: string): boolean {
  const identity = chapterIdentity(query);
  return Boolean(identity && identity.kind !== 'numbered' && !/区别|对比|比较|difference|compare/i.test(query));
}

export function findRequestedSubtree(
  manifest: KnowledgeManifest,
  query: string,
): { section: KnowledgeSection; sectionIds: Set<string> } | undefined {
  const explicitChapter = chapterIdentity(query);
  if (
    (!/总结|综述|概述|整体|进展|完成了什么|主要|有哪些|什么要求|如何|\b(?:overview|summary|summaries|summari[sz]e|requirements|progress)\b/i.test(
      query,
    ) && (!explicitChapter || explicitChapter.kind === 'numbered')) ||
    /区别|对比|比较|difference|compare/i.test(query)
  )
    return undefined;
  const sections = manifest.sections?.every((section) => section.ancestorSectionIds != null)
    ? manifest.sections
    : buildKnowledgeSections(manifest.blocks);
  const queryDate = knowledgeDateIdentity(query);
  if (queryDate?.ambiguous) return undefined;
  if (queryDate && queryDate.year == null) {
    const years = new Set(sections.flatMap(section => {
      const date = knowledgeDateIdentity(section.headingPath.at(-1) ?? '');
      return date && !date.ambiguous && date.month === queryDate.month && date.day === queryDate.day && date.year != null ? [date.year] : [];
    }));
    if (years.size > 1) return undefined;
  }
  const parents = new Set(sections.flatMap((section) => section.parentSectionId ?? []));
  let target: KnowledgeSection | undefined;
  let targetScore = 0;
  for (const section of sections) {
    const score = headingMatch(query, section.headingPath.at(-1) ?? '');
    if (!parents.has(section.id) && !(explicitChapter && explicitChapter.kind !== 'numbered' && score === 100)) continue;
    if (!score || score < targetScore) continue;
    if (score === targetScore && target && section.headingPath.length <= target.headingPath.length)
      continue;
    target = section;
    targetScore = score;
  }
  if (!target) return undefined;
  const requestedTarget = target;
  const normalizedQuery = compact(query);
  const namedChild = sections.find((section) => {
    const heading = compact(section.headingPath.at(-1) ?? '');
    return (
      section.ancestorSectionIds?.includes(requestedTarget.id) &&
      heading.length >= 3 &&
      normalizedQuery.includes(heading)
    );
  });
  if (namedChild && !parents.has(namedChild.id) && (!explicitChapter || explicitChapter.kind === 'numbered')) return undefined;
  const selected = namedChild ?? requestedTarget;
  return {
    section: selected,
    sectionIds: new Set(
      sections
        .filter(
          (section) =>
            section.id === selected.id || section.ancestorSectionIds?.includes(selected.id),
        )
        .map((section) => section.id),
    ),
  };
}
