import { uiCopy } from "./community/advanced-copy.ts";
import type { EvidencePdfPreview, EvidencePreview } from "../../src/shared/preview.ts";

// These dimensions stay below four million pixels. Only the visible page is
// painted; the component owns a small, disposable cache of PNG object URLs.
export const PREVIEW_WIDTH = 1680;
export const PREVIEW_HEIGHT = 2240;
const MARGIN = 88;
const CONTENT_WIDTH = PREVIEW_WIDTH - MARGIN * 2;
const FONT = '"Noto Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif';
const BODY_FONT = `30px ${FONT}`;
const LINE_HEIGHT = 48;
const MAX_PAGES = 160;

type TextCommand = { kind: "text"; x: number; y: number; text: string; font: string; color?: string };
type BoxCommand = { kind: "box"; x: number; y: number; width: number; height: number; fill?: string; stroke?: string };
export type PreviewCommand = TextCommand | BoxCommand;
export type PreviewPage = { commands: PreviewCommand[]; hasHighlight: boolean };
export type PreviewPlan = { pages: PreviewPage[]; truncated: boolean };
type Measure = (text: string, font: string) => number;

export function wrapPreviewText(text: string, width: number, font: string, measure: Measure): string[] {
  const lines: string[] = [];
  for (const paragraph of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (!paragraph) { lines.push(""); continue; }
    const characters = Array.from(paragraph);
    let start = 0;
    while (start < characters.length) {
      // Find the line boundary with exponential/binary probes instead of
      // remeasuring an ever-growing string for every character. This keeps long
      // Chinese paragraphs and table cells responsive without changing the text.
      const remaining = characters.length - start;
      const fits = (length: number) => measure(characters.slice(start, start + length).join(""), font) <= width;
      let low = 1;
      let high = Math.min(2, remaining);
      while (high < remaining && fits(high)) { low = high; high = Math.min(high * 2, remaining); }
      if (fits(high)) low = high;
      else while (low + 1 < high) {
        const middle = Math.floor((low + high) / 2);
        if (fits(middle)) low = middle; else high = middle;
      }
      lines.push(characters.slice(start, start + low).join(""));
      start += low;
    }
  }
  return lines.length ? lines : [""];
}

function highlightBox(x: number, y: number, width: number, height: number): BoxCommand {
  return { kind: "box", x, y, width, height, fill: "rgba(225, 63, 58, 0.13)", stroke: "rgba(204, 48, 43, 0.75)" };
}

/** Pure layout so pagination, row preservation and bounded canvas sizes can be tested without a browser. */
export function planEvidencePreview(preview: EvidencePreview, measure: Measure): PreviewPlan {
  const pages: PreviewPage[] = [{ commands: [], hasHighlight: false }];
  let page = pages[0];
  let y = MARGIN;
  let truncated = preview.truncated;
  let pendingTableNotes = new Set<string>();
  const nextPage = () => {
    if (pages.length >= MAX_PAGES) { truncated = true; return false; }
    page = { commands: [], hasHighlight: false };
    pages.push(page);
    y = MARGIN;
    return true;
  };
  const addLines = (text: string, font: string, highlight: boolean, lineHeight = LINE_HEIGHT, inset = 0) => {
    for (const line of wrapPreviewText(text, CONTENT_WIDTH - inset * 2, font, measure)) {
      if (y + lineHeight > PREVIEW_HEIGHT - MARGIN && !nextPage()) return false;
      if (highlight) {
        page.commands.push(highlightBox(MARGIN - 12, y - 4, CONTENT_WIDTH + 24, lineHeight));
        page.hasHighlight = true;
      }
      page.commands.push({ kind: "text", x: MARGIN + inset, y: y + 32, text: line, font });
      y += lineHeight;
    }
    y += 18;
    return true;
  };

  for (const block of preview.blocks) {
    // Docling also keeps table notes as their original adjacent paragraphs.
    // Draw their table metadata once without repeating the same source text.
    if ((block.kind === "paragraph" || block.kind === "list") && pendingTableNotes.delete(block.text.trim())) continue;
    pendingTableNotes.clear();
    if (pages.length >= MAX_PAGES && y >= PREVIEW_HEIGHT - MARGIN - LINE_HEIGHT) { truncated = true; break; }
    if (block.kind !== "table" || !block.rows?.length) {
      const font = block.kind === "heading" ? `600 38px ${FONT}` : block.kind === "code" ? `27px monospace` : BODY_FONT;
      if (!addLines(block.text, font, block.highlight, block.kind === "heading" ? 58 : LINE_HEIGHT)) break;
      continue;
    }
    if (block.caption && !addLines(block.caption, `600 32px ${FONT}`, false, 50)) break;
    const columnCount = Math.max(1, ...block.rows.map(row => row.length));
    // Wide tables are divided into column bands, repeating their first column
    // as the row identifier. No columns are silently dropped or made illegible.
    const columnsPerBand = 8;
    const bands: number[][] = [];
    for (let start = 0; start < columnCount;) {
      const columns = start === 0
        ? Array.from({ length: Math.min(columnsPerBand, columnCount) }, (_, index) => index)
        : [0, ...Array.from({ length: Math.min(columnsPerBand - 1, columnCount - start) }, (_, index) => start + index)];
      bands.push(columns);
      start += start === 0 ? columnsPerBand : columnsPerBand - 1;
    }
    const headerCount = Math.max(0, Math.min(block.headerRows ?? 1, block.rows.length));
    let stopped = false;
    for (let bandIndex = 0; bandIndex < bands.length; bandIndex++) {
      if (bandIndex > 0 && !nextPage()) { stopped = true; break; }
      const columns = bands[bandIndex];
      const widths = columns.map(() => CONTENT_WIDTH / columns.length);
      const tableFont = columns.length > 6 ? `25px ${FONT}` : `28px ${FONT}`;
      const rowLineHeight = columns.length > 6 ? 36 : 40;
      const rowLines = (row: string[]) => columns.map((column, index) => wrapPreviewText(String(row[column] ?? ""), widths[index] - 24, tableFont, measure));
      const paintRow = (lines: string[][], offset: number, count: number, isHeader: boolean, highlighted: boolean) => {
        const height = count * rowLineHeight + 24;
        let x = MARGIN;
        columns.forEach((_, column) => {
          page.commands.push({ kind: "box", x, y, width: widths[column], height, fill: isHeader ? "#f0f4f3" : "#ffffff", stroke: "#cbd5d1" });
          if (highlighted) page.commands.push(highlightBox(x, y, widths[column], height));
          for (let line = 0; line < count; line++) {
            const text = lines[column][offset + line];
            if (text !== undefined) page.commands.push({ kind: "text", x: x + 12, y: y + 12 + (line + 0.8) * rowLineHeight, text, font: tableFont });
          }
          x += widths[column];
        });
        page.hasHighlight ||= highlighted;
        y += height;
      };
      const paintRepeatedHeaders = () => {
        let repeatedHeight = 0;
        for (let index = 0; index < headerCount; index++) {
          const lines = rowLines(block.rows![index]);
          const count = Math.max(...lines.map(item => item.length));
          // A malformed header must not fill a new page forever.
          const height = count * rowLineHeight + 24;
          if (repeatedHeight + height > (PREVIEW_HEIGHT - MARGIN * 2) / 3) break;
          paintRow(lines, 0, count, true, false);
          repeatedHeight += height;
        }
      };
      for (let rowIndex = 0; rowIndex < block.rows.length; rowIndex++) {
        const lines = rowLines(block.rows[rowIndex]);
        const lineCount = Math.max(...lines.map(item => item.length));
        let offset = 0;
        const isHeader = rowIndex < headerCount;
        // Preview IDs identify the canonical source block, not an individual
        // answer's selected cells. Label this honestly as the hit table range.
        const highlighted = block.highlight && !isHeader;
        while (offset < lineCount) {
          let availableLines = Math.floor((PREVIEW_HEIGHT - MARGIN - y - 24) / rowLineHeight);
          const remainingLines = lineCount - offset;
          if (availableLines < 1 || (offset === 0 && remainingLines > availableLines && remainingLines * rowLineHeight + 24 < PREVIEW_HEIGHT - MARGIN * 2 - 300)) {
            if (!nextPage()) { stopped = true; break; }
            if (!isHeader) paintRepeatedHeaders();
            availableLines = Math.max(1, Math.floor((PREVIEW_HEIGHT - MARGIN - y - 24) / rowLineHeight));
          }
          const count = Math.min(remainingLines, availableLines);
          paintRow(lines, offset, count, isHeader, highlighted);
          offset += count;
        }
        if (stopped) break;
      }
      if (stopped) break;
      y += 28;
    }
    if (stopped) break;
    for (const note of block.notes || []) {
      if (!addLines(note, BODY_FONT, false)) { stopped = true; break; }
      pendingTableNotes.add(note.trim());
    }
    if (stopped) break;
  }
  if (!preview.blocks.length) addLines(uiCopy("未找到可预览的内容，请查看文字摘录或打开原文件。"), BODY_FONT, false);
  return { pages, truncated };
}

export function createPreviewPlan(preview: EvidencePreview): PreviewPlan {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context) throw new Error(uiCopy("浏览器暂不支持生成证据图片，请查看文字摘录。"));
  const measurements = new Map<string, number>();
  return planEvidencePreview(preview, (text, font) => {
    const key = font + "\n" + text;
    const cached = measurements.get(key);
    if (cached !== undefined) return cached;
    if (context.font !== font) context.font = font;
    const width = context.measureText(text).width;
    if (measurements.size < 4096) measurements.set(key, width);
    return width;
  });
}

export async function renderPreviewPage(page: PreviewPage, pageIndex: number): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = PREVIEW_WIDTH;
  canvas.height = PREVIEW_HEIGHT;
  const context = canvas.getContext("2d");
  if (!context) throw new Error(uiCopy("浏览器暂不支持生成证据图片。"));
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.textBaseline = "alphabetic";
  for (const command of page.commands) {
    if (command.kind === "text") {
      context.font = command.font;
      context.fillStyle = command.color || "#243631";
      context.fillText(command.text, command.x, command.y);
    } else {
      if (command.fill) { context.fillStyle = command.fill; context.fillRect(command.x, command.y, command.width, command.height); }
      if (command.stroke) { context.strokeStyle = command.stroke; context.lineWidth = 1.4; context.strokeRect(command.x, command.y, command.width, command.height); }
    }
  }
  context.font = `22px ${FONT}`;
  context.fillStyle = "#7b8c85";
  context.fillText(uiCopy("规范排版预览 · {0}", pageIndex + 1), MARGIN, PREVIEW_HEIGHT - 30);
  return new Promise((resolve, reject) => canvas.toBlob(blob => {
    canvas.width = 0;
    canvas.height = 0;
    if (blob) resolve(blob); else reject(new Error(uiCopy("证据图片生成失败，请重试。")));
  }, "image/png"));
}

function normalizedText(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}
function grams(value: string): Set<string> {
  const result = new Set<string>();
  for (let index = 0; index < value.length - 2; index++) result.add(value.slice(index, index + 3));
  return result;
}
function numericAgreement(target: string, candidate: string): number {
  const expected = target.normalize("NFKC").match(/\d+(?:\.\d+)?/g) || [];
  if (expected.length < 4) return 1;
  const available = new Map<string, number>();
  for (const value of candidate.normalize("NFKC").match(/\d+(?:\.\d+)?/g) || []) available.set(value, (available.get(value) || 0) + 1);
  let matched = 0;
  for (const value of expected) {
    const count = available.get(value) || 0;
    if (count > 0) { matched++; available.set(value, count - 1); }
  }
  return matched / expected.length;
}
function validBox(box: [number, number, number, number]): boolean {
  const [x, y, width, height] = box;
  return [x, y, width, height].every(Number.isFinite) && x >= 0 && y >= 0 && width > 0 && height > 0 && x + width <= 1.001 && y + height <= 1.001;
}

/** Refuse uncertain geometry: a wrong hit box is worse than an honest fallback. */
export function matchPdfHighlights(preview: EvidencePreview, pdf: EvidencePdfPreview): EvidencePdfPreview["regions"] {
  const targets = preview.blocks.filter(block => block.highlight && (!block.pageStart || pdf.page >= block.pageStart) && (!block.pageEnd || pdf.page <= block.pageEnd));
  const matches: EvidencePdfPreview["regions"] = [];
  for (const target of targets) {
    // Stored parser provenance belongs to this authorized revision. Prefer it
    // even when OCR text differs or the native PDF has no table text region.
    const locations = target.sourceLocations?.filter(location => location.page === pdf.page && validBox(location.box)) || [];
    if (target.sourceLocations?.length) {
      for (const location of locations) matches.push({ kind: target.kind === "table" ? "table" : "text", text: target.text, box: location.box });
      // Geometry from another page (or malformed stored geometry) must not be
      // replaced with a plausible-looking fuzzy match on the current page.
      continue;
    }
    const rawTarget = target.kind === "table" && target.rows?.length ? target.rows.map(row => row.join(" ")).join(" ") : target.text;
    const targetText = normalizedText(rawTarget);
    if (targetText.length < 24) continue;
    const targetGrams = grams(targetText);
    const ranked = pdf.regions.filter(region => (target.kind === "table") === (region.kind === "table")).map(region => {
      const value = normalizedText(region.text);
      if (value.length < 20 || (target.kind === "table" && numericAgreement(rawTarget, region.text) < 0.9)) return { region, score: 0 };
      const candidates = grams(value);
      let overlap = 0;
      for (const gram of candidates) if (targetGrams.has(gram)) overlap++;
      const shorter = Math.min(candidates.size, targetGrams.size);
      const ratio = Math.min(value.length, targetText.length) / Math.max(value.length, targetText.length);
      // Table text must agree in most of its body, not merely its title/header.
      const score = shorter ? overlap / shorter * Math.min(1, ratio / (target.kind === "table" ? 0.55 : 0.35)) : 0;
      return { region, score };
    }).sort((a, b) => b.score - a.score);
    const best = ranked[0];
    if (!best || best.score < (target.kind === "table" ? 0.9 : 0.8) || (ranked[1] && best.score - ranked[1].score < 0.08 && best.score < 0.95)) continue;
    const [x, y, width, height] = best.region.box;
    if (!validBox(best.region.box)) continue;
    if (width * height > 0.94) continue;
    if (!matches.includes(best.region)) matches.push(best.region);
  }
  return matches;
}
