import { uiCopy } from "./community/advanced-copy.ts";
import type { Evidence } from "../../src/shared/types.ts";
import type { EvidencePreview } from "../../src/shared/preview.ts";
import { RequestError } from "./api.ts";

// The DTO stores the excerpt twice (sourceText and one layout block), keeping
// its total text within the same 80,000-character budget as source previews.
export const MAX_HISTORICAL_EXCERPT_CHARACTERS = 40_000;

export function isUnavailableEvidence(error: unknown): boolean {
  return error instanceof RequestError && error.status === 404 && error.code === "EVIDENCE_NOT_FOUND";
}

/** A saved citation is a history snapshot, never a substitute for a current source. */
export function historicalEvidencePreview(evidence: Evidence, error: unknown): EvidencePreview | undefined {
  if (!isUnavailableEvidence(error) ||
      typeof evidence.text !== "string" || !evidence.text.trim()) return undefined;
  let text = evidence.text.slice(0, MAX_HISTORICAL_EXCERPT_CHARACTERS);
  // Avoid cutting an emoji/supplementary character in half at the bound.
  if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
  return {
    documentId: evidence.documentId,
    revision: evidence.revision,
    filename: evidence.filename,
    title: uiCopy("历史摘录预览"),
    format: "text",
    // Historical citations have no trusted current page count or geometry.
    // Render all saved content as literal text: no links, HTML or image loads.
    blocks: [{ id: "historical-excerpt", kind: "paragraph", text, highlight: true }],
    sourceText: text,
    truncated: text.length !== evidence.text.length,
  };
}
