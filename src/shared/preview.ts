/** UI-only source previews. Never attach these objects to retrieval results or model messages. */
export type EvidencePreviewBlock = {
  id: string;
  kind: 'heading' | 'paragraph' | 'code' | 'list' | 'table';
  text: string;
  rows?: string[][];
  headerRows?: number;
  caption?: string;
  notes?: string[];
  pageStart?: number;
  pageEnd?: number;
  /** Trusted parser source positions, normalized to [0, 1], top-left origin. */
  sourceLocations?: Array<{ page: number; box: [number, number, number, number] }>;
  highlight: boolean;
};

export type EvidencePreview = {
  documentId: string;
  revision: string;
  filename: string;
  title: string;
  format: 'pdf' | 'docx' | 'markdown' | 'text';
  pageStart?: number;
  pageEnd?: number;
  pageCount?: number;
  /** The bounded source-page window available through the UI renderer. */
  previewPageStart?: number;
  previewPageEnd?: number;
  blocks: EvidencePreviewBlock[];
  /** Canonical indexed chunk text, without generated retrieval annotations. */
  sourceText: string;
  truncated: boolean;
};

export type EvidencePdfPreview = {
  version: 1;
  page: number;
  width: number;
  height: number;
  /** PNG bytes as plain base64, without a data URL prefix. */
  imageBase64: string;
  regions: Array<{
    kind: 'table' | 'text';
    text: string;
    /** Left/top/width/height, normalized to [0, 1], with a top-left origin. */
    box: [number, number, number, number];
  }>;
  warning?: string;
};
