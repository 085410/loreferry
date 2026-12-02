/** Adapted independently from RateChat Plus / LibreChat; MIT license in LICENSE.upstream. */
import type { KnowledgeBlock, KnowledgeManifest } from './manifest.ts';
import { serializeKnowledgeTable } from './manifest.ts';
import { deterministicKnowledgeOverlapScore, extractExplicitKnowledgeEntities, hasConflictingKnowledgeEditions, normalizeKnowledgeRetrievalEntities } from './query.ts';
import { knowledgeDateIdentity } from './hierarchy.ts';

export type TableSelectionDiagnostics = {
  matchedEntityCount: number;
  selectedRowCount: number;
  selectedColumnGroupCount: number;
  selectedSubcolumnCount: number;
  selectedCellCount: number;
  expectedCellCount: number;
  selectionCompleteness: 'COMPLETE' | 'PARTIAL';
  expansionReason:
    | 'NONE'
    | 'EXPLICIT_MULTI_DIMENSION_QUERY'
    | 'SIBLING_GROUP_COMPLETION'
    | 'CONTEXTUAL_HEADER_RESOLUTION';
};

export type ResolvedTableEvidence = {
  text: string;
  score: number;
  intentScore: number;
  rowIndexes: number[];
  columnIndexes: number[];
  headerPaths: string[][];
  selectionIntent: {
    rowLabels: string[];
    requestedRowCount: number;
    columnGroupPaths: string[][];
    subcolumns: string[];
    requestedColumnGroupCount: number;
  };
  diagnostics: TableSelectionDiagnostics;
};

const compact = (value: string): string =>
  normalizeKnowledgeRetrievalEntities(value.normalize('NFKC')).toLowerCase().replace(/\s+/g, '');
const numeric = (value: string): boolean => /^[\s\d.,%+−–—<>≤≥/-]+$/.test(value);
const unique = (values: string[]): string[] => [...new Set(values.filter((value) => value.trim()))];

type ColumnGroup = { path: string[]; columns: number[] };
const LATER_PHASE = /正式|最终|后续|长期|\b(?:final|permanent|subsequent)\b/i;
const UNIT_ENTITY = /^(?:m[23]|cm[23]|mm[23]|km[23]|nm3)$/;
const EDITION_HEADER = /版本|版次|\b(?:edition|version)\b/i;

function explicitEditionLabel(value: string): string | undefined {
  return /^(?:第\s*)?(\d{4})(?:\s*年)?\s*版(?:本)?$|^(?:edition|version)\s*(\d{4})$/i.exec(value.trim())?.slice(1).find(Boolean);
}

/** Explicit version fields constrain source tables even when only a fallback slice would fit. */
export function tableHasRequestedEdition(block: KnowledgeBlock, query: string): boolean {
  if (hasConflictingKnowledgeEditions(query, serializeKnowledgeTable(block))) return false;
  const requested = new Set(extractExplicitKnowledgeEntities(query).flatMap((entity) => entity.edition ? [entity.edition] : []));
  if (!requested.size || !block.rows?.length || !block.headerRows) return true;
  const headers = block.rows.slice(0, block.headerRows);
  const headerEditions = headers.flatMap((row) => row.map(explicitEditionLabel).filter((value): value is string => Boolean(value)));
  if (headerEditions.length && !headerEditions.some((edition) => requested.has(edition))) return false;
  const versionColumns = Array.from({ length: Math.max(...headers.map((row) => row.length)) }, (_, column) => column)
    .filter((column) => EDITION_HEADER.test(headers.map((row) => row[column] ?? '').join(' ')));
  const rowEditions = block.rows.slice(block.headerRows).flatMap((row) => versionColumns.flatMap((column) => {
    const cell = row[column] ?? '';
    const edition = explicitEditionLabel(cell) ?? (/^\s*\d{4}\s*$/.test(cell) ? cell.trim() : undefined);
    return edition ? [edition] : [];
  }));
  return !rowEditions.length || rowEditions.some((edition) => requested.has(edition));
}

/** A source-only projection shared by precise rows, whole tables and budget fallbacks. */
export function projectKnowledgeTableEditions(block: KnowledgeBlock, query: string): {
  table: KnowledgeBlock; filtered: boolean; rowIndexes: number[]; columnIndexes: number[];
} | undefined {
  if (!tableHasRequestedEdition(block, query)) return;
  const requested = new Set(extractExplicitKnowledgeEntities(query).flatMap((entity) => entity.edition ? [entity.edition] : []));
  if (!requested.size || !block.rows?.length || !block.headerRows)
    return { table: block, filtered: false, rowIndexes: [], columnIndexes: [] };
  const rows = block.rows, headerCount = Math.min(block.headerRows, rows.length);
  const width = Math.max(...rows.map((row) => row.length));
  const headers = Array.from({ length: width }, (_, column) => rows.slice(0, headerCount).map((row) => row[column] ?? ''));
  const columnIndexes = Array.from({ length: width }, (_, column) => column).filter((column) => {
    const path = headers[column];
    if (hasConflictingKnowledgeEditions(query, path.join(' '))) return false;
    const editions = path.flatMap((cell) => {
      const edition = explicitEditionLabel(cell) ?? (path.some(value => EDITION_HEADER.test(value)) && /^\s*\d{4}\s*$/.test(cell) ? cell.trim() : undefined);
      return edition ? [edition] : [];
    });
    return !editions.length || editions.some((edition) => requested.has(edition));
  });
  const rowIndexes = rows.map((_row, index) => index).filter((index) => {
    if (index < headerCount) return true;
    const row = rows[index];
    if (hasConflictingKnowledgeEditions(query, row.join(' '))) return false;
    return !row.some((cell, column) => {
      if (!EDITION_HEADER.test(headers[column]?.join(' ') ?? '')) return false;
      const edition = explicitEditionLabel(cell) ?? (/^\s*\d{4}\s*$/.test(cell) ? cell.trim() : undefined);
      return edition != null && !requested.has(edition);
    });
  });
  if (rowIndexes.length <= headerCount || !columnIndexes.length) return;
  const notes = (block.notes ?? []).filter((note) => !hasConflictingKnowledgeEditions(query, note));
  const filtered = rowIndexes.length !== rows.length || columnIndexes.length !== width || notes.length !== (block.notes ?? []).length;
  if (!filtered) return { table: block, filtered: false, rowIndexes: [], columnIndexes: [] };
  const table = { ...block, rows: rowIndexes.map((index) => columnIndexes.map((column) => rows[index][column] ?? '')), notes };
  table.text = serializeKnowledgeTable(table);
  return { table, filtered, rowIndexes, columnIndexes };
}

function tableTechnicalEntities(query: string): string[] {
  let seed = normalizeKnowledgeRetrievalEntities(query.normalize('NFKC')).toLowerCase();
  // Explicit document identities are scope constraints, not row keys. Preserve
  // numeric suffix boundaries so GB3095 never strips a different GB30950 key;
  // allow the slash/space variants already recognized by the shared parser.
  for (const entity of extractExplicitKnowledgeEntities(query)) {
    const match = /^([a-z]+)(\d+)$/i.exec(entity.key);
    if (!match) continue;
    const prefix = [...match[1]].join('[\\s/]*');
    seed = seed.replace(new RegExp(`\\b${prefix}[\\s_-]*${match[2]}(?:[\\s_\\u2013\\u2014-]+\\d{4})?(?![a-z\\d])`, 'gi'), ' ');
  }
  return unique(seed.match(/\b[a-z]+[-_]?\d+(?:\.\d+)*(?![a-z\d.])/g) ?? []).filter(entity => !UNIT_ENTITY.test(entity));
}

/** Only canonical nearby prose from this table's own section may resolve implicit headers. */
export function tableSelectionContext(
  manifest: KnowledgeManifest,
  table: KnowledgeBlock,
): KnowledgeBlock[] {
  const index = manifest.blocks.indexOf(table);
  if (index < 0) return [];
  return manifest.blocks
    .slice(Math.max(0, index - 16), index + 17)
    .filter(
      (block) =>
        block.sectionId === table.sectionId &&
        (block.kind === 'paragraph' || block.kind === 'list'),
    );
}

/** A later/final phase is inferred from dated source clauses, never from a domain header alias. */
function datedColumnGroups(
  groups: ColumnGroup[],
  context: KnowledgeBlock[],
): { ordered: ColumnGroup[]; rule: KnowledgeBlock } | undefined {
  if (groups.length < 2) return;
  const labels = groups.map((group) => group.path.at(-1) ?? '');
  if (labels.some((label) => !label)) return;
  for (const block of context) {
    const dates = new Map<ColumnGroup, number>();
    for (const clause of block.text.split(/[;；。\n]|(?<=[a-z\d)])\.\s+(?=[A-Z])/)) {
      if (!/执行|实施|适用|采用|生效|\b(?:apply|applies|effective|implement)\b/i.test(clause))
        continue;
      let text = compact(clause);
      const matched: ColumnGroup[] = [];
      for (const group of [...groups].sort(
        (left, right) => right.path.at(-1)!.length - left.path.at(-1)!.length,
      )) {
        const label = compact(group.path.at(-1)!);
        if (!text.includes(label)) continue;
        matched.push(group);
        text = text.replaceAll(label, '');
      }
      const date = knowledgeDateIdentity(clause);
      if (matched.length === 1 && date && !date.ambiguous && date.year != null)
        dates.set(matched[0], date.year * 10000 + date.month * 100 + date.day);
    }
    if (dates.size !== groups.length || new Set(dates.values()).size !== groups.length) continue;
    return {
      ordered: [...groups].sort((left, right) => dates.get(left)! - dates.get(right)!),
      rule: block,
    };
  }
}

function selectColumns(input: {
  headers: string[][];
  valueColumns: number[];
  query: string;
  caption: string;
  rowLabels: string[];
  context: KnowledgeBlock[];
}) {
  const { headers, valueColumns, rowLabels, context } = input;
  const query = compact(input.query);
  const byPath = new Map<string, ColumnGroup>();
  for (const column of valueColumns) {
    const path = headers[column].slice(0, -1);
    const key = JSON.stringify(path);
    const group = byPath.get(key) ?? { path, columns: [] };
    group.columns.push(column);
    byPath.set(key, group);
  }
  const requestedEditions = new Set(extractExplicitKnowledgeEntities(input.query).flatMap((entity) => entity.edition ? [entity.edition] : []));
  const groups = [...byPath.values()].filter((group) => {
    if (hasConflictingKnowledgeEditions(input.query, group.path.join(' '))) return false;
    const edition = group.path.map(explicitEditionLabel).find(Boolean);
    return !edition || !requestedEditions.size || requestedEditions.has(edition);
  });
  const subcolumns = unique(valueColumns.map((column) => headers[column].at(-1) ?? ''));
  const requestedSubcolumns = subcolumns.filter((label) => query.includes(compact(label)));
  const selectedSubcolumns = requestedSubcolumns.length ? requestedSubcolumns : subcolumns;
  const depth = Math.max(0, ...groups.map((group) => group.path.length));
  const explicitGroupComparison = /区分|对比|比较|分别(?:给出|列出)|\bcompare\b/i.test(input.query);
  const matchedLevels = Array.from({ length: depth }, (_, level) => {
    const labels = unique(groups.map((group) => group.path[level] ?? ''));
    return labels.filter((label) => {
      let hint = compact(label);
      for (const other of labels) {
        if (other !== label && hint.includes(compact(other)))
          hint = hint.replace(compact(other), '');
      }
      if (!query.includes(hint)) {
        for (let offset = 2; offset <= hint.length - 2; offset++) {
          if (!compact(input.caption).includes(hint.slice(offset))) continue;
          hint = hint.slice(0, offset);
          break;
        }
      }
      if (hint.length < 2) return false;
      if (compact(input.caption).includes(hint)) {
        const othersRemoved = labels.reduce(
          (text, other) =>
            other !== label && compact(other).includes(hint)
              ? text.replaceAll(compact(other), '')
              : text,
          query,
        );
        return explicitGroupComparison && othersRemoved !== query && othersRemoved.includes(hint);
      }
      return query.includes(hint);
    });
  });
  const hasGroupMatch = matchedLevels.some((labels) => labels.length);
  const hasPhaseGroupMatch = Boolean(matchedLevels.at(-1)?.length);
  const directGroups = hasGroupMatch
    ? groups.filter((group) =>
        matchedLevels.every(
          (labels, level) => !labels.length || labels.includes(group.path[level]),
        ),
      )
    : [];
  const phaseLabel = input.query.match(LATER_PHASE)?.[0];
  const literalPhase =
    phaseLabel &&
    directGroups.some((group) =>
      group.path.some((label) => compact(label).includes(compact(phaseLabel))),
    );
  const phaseScope = groups.filter((group) =>
    matchedLevels
      .slice(0, -1)
      .every((labels, level) => !labels.length || labels.includes(group.path[level])),
  );
  const dated = phaseLabel && !literalPhase ? datedColumnGroups(phaseScope, context) : undefined;
  const contextualGroup = dated?.ordered.at(-1);
  let groupQuery = input.query.normalize('NFKC').toLowerCase();
  for (const label of [...rowLabels, ...subcolumns])
    groupQuery = groupQuery.replaceAll(label.normalize('NFKC').toLowerCase(), '');
  const allGroups =
    /(?:全部|所有|两|二)(?:个|种|套)?(?:列组|组|口径)|both\s*(?:column\s*)?groups|all\s*(?:column\s*)?groups/i.test(
      input.query,
    );
  const groupContrast =
    hasPhaseGroupMatch &&
    /(?:和|与|及|、|\band\b|\bversus\b|\bvs\b)/i.test(groupQuery) &&
    Boolean(phaseLabel);
  const requestedMultipleGroups = allGroups || groupContrast;
  let selectedGroups = directGroups;
  let expansionReason: TableSelectionDiagnostics['expansionReason'] = 'NONE';
  if (contextualGroup) {
    selectedGroups = [...new Set([...(hasPhaseGroupMatch ? directGroups : []), contextualGroup])];
    expansionReason =
      selectedGroups.length > 1 ? 'SIBLING_GROUP_COMPLETION' : 'CONTEXTUAL_HEADER_RESOLUTION';
  }
  if (allGroups) selectedGroups = phaseScope;
  if (!selectedGroups.length) selectedGroups = groups;
  const requestedColumnGroupCount = requestedMultipleGroups
    ? Math.max(2, selectedGroups.length)
    : selectedGroups.length;
  const columns = selectedGroups
    .flatMap((group) =>
      group.columns.filter((column) => selectedSubcolumns.includes(headers[column].at(-1) ?? '')),
    )
    .sort((left, right) => left - right);
  return {
    columns,
    groups: selectedGroups,
    subcolumns: selectedSubcolumns,
    requestedColumnGroupCount,
    explicitMultiple:
      requestedMultipleGroups || directGroups.length > 1 || requestedSubcolumns.length > 1,
    unresolvedContext: Boolean(phaseLabel && !contextualGroup && !literalPhase),
    contextualMapping:
      contextualGroup && dated
        ? `【检索注解】表头对应说明（依据原文规则 ${dated.rule.id}；页码：${dated.rule.pageStart ?? dated.rule.page ?? '未标注'}）：“${phaseLabel}”对应“${contextualGroup.path.join(' / ')}”。该对应为检索解释，表头名称沿用原文。`
        : undefined,
    expansionReason,
  };
}

/** Resolve only source cells. Repeated leading row keys reconnect split/merged row labels. */
export function resolveTableEvidence(
  block: KnowledgeBlock,
  query: string,
  context: KnowledgeBlock[] = [],
): ResolvedTableEvidence | undefined {
  if (block.kind !== 'table' || !block.rows?.length || !block.headerRows) return;
  const projection = projectKnowledgeTableEditions(block, query);
  if (!projection) return;
  block = projection.table;
  if (!block.rows?.length || !block.headerRows) return;
  const rows = block.rows;
  const headerCount = Math.min(block.headerRows, rows.length);
  const width = Math.max(...rows.map((row) => row.length));
  const headers = Array.from({ length: width }, (_, column) =>
    unique(rows.slice(0, headerCount).map((row) => row[column] ?? '')),
  );
  const queryText = compact(query);
  const requestedEditions = new Set(extractExplicitKnowledgeEntities(query).flatMap((entity) => entity.edition ? [entity.edition] : []));
  const entities = tableTechnicalEntities(query);
  const labelColumns = [0, 1].filter(
    (column) =>
      column < width &&
      !/时间|频次|日期|time|period|frequency|date/i.test(headers[column].join(' ')) &&
      rows.slice(headerCount).some((row) => row[column]?.trim() && !numeric(row[column])),
  );
  const keyed = /序号|编号|项目|名称|\b(?:id|no|item|name|code)\b/i.test(headers[0].join(' '));
  const groups: number[][] = [];
  for (let index = headerCount; index < rows.length; index++) {
    const previous = groups.at(-1);
    if (keyed && previous && rows[index][0]?.trim() && rows[index][0] === rows[previous[0]][0])
      previous.push(index);
    else groups.push([index]);
  }
  const candidates = groups
    .map((indexes) => {
      const labels = unique(
        indexes.flatMap((index) => labelColumns.map((column) => rows[index][column] ?? '')),
      );
      const matched = entities.filter((entity) => labels.some((value) => {
        const label = compact(value), at = label.indexOf(entity);
        return at >= 0 && !/[a-z\d]/.test(label[at - 1] ?? '') &&
          !/[a-z\d.]/.test(label[at + entity.length] ?? '');
      }));
      const score = entities.length
        ? matched.length * 100
        : deterministicKnowledgeOverlapScore(query, labels.join(' '));
      return { indexes, labels, score, matched };
    })
    .filter(({ score }) => score >= (entities.length ? 100 : 2));
  if (!candidates.length) return;
  const best = Math.max(...candidates.map(({ score }) => score));
  const matchedGroups = candidates.filter(({ score }) => score === best);
  const matchedRows = matchedGroups.flatMap(({ indexes, labels }) =>
    indexes.map((index) => ({ index, labels })),
  );
  const rowQualifiers = new Map<number, Set<string>>();
  for (const row of rows.slice(headerCount)) {
    row.forEach((cell, column) => {
      if (
        labelColumns.includes(column) ||
        numeric(cell) ||
        compact(cell).length < 2 ||
        !queryText.includes(compact(cell))
      )
        return;
      const values = rowQualifiers.get(column) ?? new Set<string>();
      values.add(cell);
      rowQualifiers.set(column, values);
    });
  }
  const selected = matchedRows.filter(({ index }) => {
    if (hasConflictingKnowledgeEditions(query, rows[index].join(' '))) return false;
    if (requestedEditions.size && rows[index].some((cell, column) => {
      if (!EDITION_HEADER.test(headers[column].join(' '))) return false;
      const edition = explicitEditionLabel(cell) ?? (/^\s*\d{4}\s*$/.test(cell) ? cell.trim() : undefined);
      return edition != null && !requestedEditions.has(edition);
    })) return false;
    return [...rowQualifiers].every(([column, values]) => values.has(rows[index][column]));
  });
  if (!selected.length) return;
  const valueColumns = Array.from({ length: width }, (_, column) => column).filter(
    (column) =>
      !labelColumns.includes(column) &&
      !(keyed && column === 0) &&
      (headers[column].length > 1 ||
        rows
          .slice(headerCount)
          .some((row) => numeric(row[column] ?? '') && (row[column] ?? '').trim())),
  );
  const rowLabels = [...rowQualifiers.values()].flatMap((values) => [...values]);
  const selection = selectColumns({
    headers,
    valueColumns,
    query,
    caption: block.caption ?? '',
    rowLabels,
    context,
  });
  const columns = Array.from({ length: width }, (_, column) => column).filter(
    (column) => !valueColumns.includes(column) || selection.columns.includes(column),
  );
  const selectedCellCount = selected.reduce(
    (count, { index }) =>
      count + selection.columns.filter((column) => rows[index][column]?.trim()).length,
    0,
  );
  const requestedRowCount = rowQualifiers.size
    ? Math.max(
        selected.length,
        [...rowQualifiers.values()].reduce(
          (count, values) => count * values.size,
          matchedGroups.length,
        ),
      )
    : selected.length;
  const expectedCellCount =
    requestedRowCount * selection.requestedColumnGroupCount * selection.subcolumns.length;
  let expansionReason: TableSelectionDiagnostics['expansionReason'] = selection.expansionReason;
  if (expansionReason === 'NONE' && (rowLabels.length > 1 || selection.explicitMultiple))
    expansionReason = 'EXPLICIT_MULTI_DIMENSION_QUERY';
  const diagnostics: TableSelectionDiagnostics = {
    matchedEntityCount: unique(matchedGroups.flatMap(({ matched }) => matched)).length,
    selectedRowCount: selected.length,
    selectedColumnGroupCount: selection.groups.length,
    selectedSubcolumnCount: selection.subcolumns.length,
    selectedCellCount,
    expectedCellCount,
    selectionCompleteness:
      selectedCellCount === expectedCellCount && !selection.unresolvedContext
        ? 'COMPLETE'
        : 'PARTIAL',
    expansionReason,
  };
  const intentScore = deterministicKnowledgeOverlapScore(
    query,
    [block.caption, ...headers.flat()].filter(Boolean).join(' '),
  );
  const lines = [
    block.caption ?? '',
    '【检索注解】表格摘录（仅包含选中行列，数值沿用原文）。',
    `【检索注解】请求覆盖：${diagnostics.selectionCompleteness === 'COMPLETE' ? '完整' : '部分'}；${selectedCellCount}/${expectedCellCount}；不补推缺失值，未解析的表头不作推断。空单元格标记为检索占位说明。`,
    selection.contextualMapping,
    ...selected.map(({ index, labels }) =>
      [
        `【检索注解】原表第${(projection.rowIndexes[index] ?? index) + 1}行；行标签：${labels.join(' / ')}`,
        ...columns.map(
          (column) =>
            `${headers[column].join(' / ') || `第${(projection.columnIndexes[column] ?? column) + 1}列（原表未标注列名）`} = ${rows[index][column] || '【检索注解：原单元格为空】'}`,
        ),
      ].join('\n'),
    ),
    ...(block.notes ?? []),
  ].filter(Boolean);
  return {
    text: lines.join('\n'),
    score: best + intentScore * 10,
    intentScore,
    rowIndexes: selected.map(({ index }) => projection.rowIndexes[index] ?? index),
    columnIndexes: columns.map((column) => projection.columnIndexes[column] ?? column),
    headerPaths: selection.columns.map((column) => headers[column]),
    selectionIntent: {
      rowLabels,
      requestedRowCount,
      columnGroupPaths: selection.groups.map((group) => group.path),
      subcolumns: selection.subcolumns,
      requestedColumnGroupCount: selection.requestedColumnGroupCount,
    },
    diagnostics,
  };
}
