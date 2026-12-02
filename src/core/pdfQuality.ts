/** Lightweight PDF layout checks. No source text is logged or sent to an LLM. */
export type PdfTextGeometry = {
  str: string;
  transform: number[];
  width: number;
  height: number;
  dir: string;
};

export type PdfPageAssessment = {
  reasons: string[];
  text: string;
  textLength: number;
  requiresTextRecovery: boolean;
};

type Matrix = [number, number, number, number, number, number];
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];
const multiply = (a: Matrix, b: Matrix): Matrix => [
  a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1],
  a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3],
  a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5],
];

/** Keep this internal shape independent from PDF.js' non-public operator args. */
function drawingSignals(
  list: { fnArray: number[]; argsArray: unknown[][] },
  ops: Record<string, number>,
  pageArea: number,
) {
  let matrix = [...IDENTITY] as Matrix;
  const stack: Matrix[] = [];
  let largestImageRatio = 0;
  let totalImageRatio = 0;
  let imageCount = 0;
  let transformCount = 0;
  let pathCount = 0;
  let substantialPath = false;
  let uncertain = false;
  for (let index = 0; index < list.fnArray.length; index++) {
    const operation = list.fnArray[index];
    const args = list.argsArray[index];
    if (operation === ops.save || operation === ops.paintFormXObjectBegin) {
      stack.push([...matrix] as Matrix);
      const transform = operation === ops.paintFormXObjectBegin ? args[0] : undefined;
      if (Array.isArray(transform) && transform.length === 6)
        matrix = multiply(matrix, transform as Matrix);
    } else if (operation === ops.restore || operation === ops.paintFormXObjectEnd) {
      matrix = stack.pop() ?? [...IDENTITY] as Matrix;
    } else if (operation === ops.transform && args.length === 6) {
      matrix = multiply(matrix, args as Matrix);
      transformCount++;
    } else if ([ops.paintImageXObject, ops.paintInlineImageXObject, ops.paintImageMaskXObject,
      ops.paintSolidColorImageMask].includes(operation)) {
      const area = Math.abs(matrix[0] * matrix[3] - matrix[1] * matrix[2]);
      largestImageRatio = Math.max(largestImageRatio, area / pageArea);
      totalImageRatio += area / pageArea;
      imageCount++;
    } else if ([ops.paintInlineImageXObjectGroup, ops.paintImageMaskXObjectGroup,
      ops.paintImageXObjectRepeat, ops.paintImageMaskXObjectRepeat].includes(operation)) {
      // Grouped/repeated image transforms have separate encodings. They are not
      // certified as simple by approximating every image as a tiny logo.
      uncertain = true;
    } else if (operation === ops.constructPath) {
      pathCount++;
      const bounds = args[2];
      if (Array.isArray(bounds) || ArrayBuffer.isView(bounds)) {
        const box = Array.from(bounds as ArrayLike<number>);
        const width = Math.abs((box[2] - box[0]) * matrix[0]);
        const height = Math.abs((box[3] - box[1]) * matrix[3]);
        if (width > 40 && height > 24) substantialPath = true;
      } else {
        uncertain = true;
      }
    } else if ([ops.beginGroup, ops.shadingFill].includes(operation)) {
      uncertain = true;
    }
  }
  // PDF.js can omit a raster exceeding maxImageSize. An unexplained graphics
  // transform must not make a mixed scan look like a blank/simple native page.
  if (transformCount && !imageCount && !pathCount) uncertain = true;
  return { largestImageRatio: Math.max(largestImageRatio, Math.min(1, totalImageRatio)),
    complexDrawing: substantialPath || pathCount >= 3, uncertain };
}

export function assessPdfPage(input: {
  width: number;
  height: number;
  items: PdfTextGeometry[];
  operators: { fnArray: number[]; argsArray: unknown[][] };
  ops: Record<string, number>;
}): PdfPageAssessment {
  const reasons = new Set<string>();
  const items = input.items.filter((item) => item.str.trim());
  const rawText = items.map((item) => item.str).join('');
  const textLength = rawText.replace(/\s/g, '').length;
  const drawings = drawingSignals(input.operators, input.ops, Math.max(1, input.width * input.height));
  if (drawings.largestImageRatio >= 0.2) reasons.add('LARGE_RASTER_REGION');
  if (drawings.complexDrawing) reasons.add('VECTOR_STRUCTURE');
  if (drawings.uncertain) reasons.add('UNCERTAIN_GRAPHICS');
  const requiresTextRecovery = textLength < 40 && drawings.largestImageRatio >= 0.2;
  if (requiresTextRecovery) reasons.add('SCAN_OR_MIXED_PAGE');
  // A page with visible drawing content but no usable text may contain outlined
  // glyphs or a scan. A genuinely blank page may remain blank on the fast path.
  if (!textLength && input.operators.fnArray.length)
    reasons.add('MISSING_NATIVE_TEXT');
  if (textLength > 0 && textLength < 40) reasons.add('SPARSE_NATIVE_TEXT');
  const suspicious = (rawText.match(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd\ue000-\uf8ff]/g) ?? []).length;
  if (suspicious > 0 && suspicious / Math.max(1, textLength) > 0.01)
    reasons.add('LOW_TEXT_QUALITY');

  type Segment = { x: number; right: number; text: string; font: number };
  type Line = { y: number; height: number; segments: Segment[] };
  const lines: Line[] = [];
  // Sorting is limited to rows already certified as a single horizontal flow.
  // Competing columns/table cells are identified below and never published as
  // the flattened fast result.
  for (const item of [...items].sort((a, b) => b.transform[5] - a.transform[5] || a.transform[4] - b.transform[4])) {
    const [a, b, c, d, x, y] = item.transform;
    if (![a, b, c, d, x, y, item.width, item.height].every(Number.isFinite)
      || item.width < 0 || item.height < 0) {
      reasons.add('INVALID_TEXT_GEOMETRY');
      continue;
    }
    if (item.dir !== 'ltr' || Math.abs(b) > 0.1 || Math.abs(c) > 0.1 || a <= 0 || d <= 0)
      reasons.add('NON_HORIZONTAL_TEXT');
    if (x < -2 || y < -2 || x > input.width + 2 || y > input.height + 2)
      reasons.add('OUT_OF_PAGE_TEXT');
    const font = Math.max(1, Math.abs(d), item.height);
    let line = lines.at(-1);
    if (line && Math.abs(line.y - y) > Math.max(2, Math.min(4, font * 0.3))) line = undefined;
    if (!line) { line = { y, height: font, segments: [] }; lines.push(line); }
    line.segments.push({ x, right: x + item.width, text: item.str, font });
    line.height = Math.max(line.height, font);
  }
  let splitRows = 0;
  const splitStarts: number[] = [];
  for (const line of lines) {
    const merged: Segment[] = [];
    for (const segment of line.segments.sort((a, b) => a.x - b.x)) {
      const previous = merged.at(-1);
      const gap = previous ? segment.x - previous.right : Infinity;
      if (previous && gap <= Math.max(12, segment.font * 1.6)) {
        if (gap < -Math.max(2, segment.font * 0.25)) reasons.add('OVERLAPPING_TEXT');
        previous.text += (gap > segment.font * 0.18 ? ' ' : '') + segment.text;
        previous.right = Math.max(previous.right, segment.right);
      } else merged.push({ ...segment });
    }
    line.segments = merged;
    if (merged.length > 1) {
      splitRows++;
      splitStarts.push(...merged.slice(1).map((segment) => segment.x));
    }
    if (merged.length >= 3) reasons.add('TABULAR_TEXT');
  }
  if (splitRows >= 2) {
    const repeatedStart = splitStarts.some((x, index) => splitStarts.some((other, otherIndex) =>
      index !== otherIndex && Math.abs(x - other) <= 10));
    if (repeatedStart) reasons.add('TABLE_OR_MULTICOLUMN_TEXT');
  } else if (splitRows > 0) {
    // Isolated widely separated text can be a two-cell table or side note; a
    // conservative first release delegates that uncertainty to structure parsing.
    reasons.add('UNCERTAIN_TEXT_LAYOUT');
  }
  const text = lines.sort((a, b) => b.y - a.y)
    .map((line) => line.segments.map((segment) => segment.text).join(' ')).join('\n');
  return { reasons: [...reasons], text, textLength, requiresTextRecovery };
}
