import { uiCopy } from "./community/advanced-copy.ts";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, FileText, ImageIcon, Maximize2, RefreshCw, ZoomIn, ZoomOut } from "lucide-react";
import type { Evidence } from "../../src/shared/types";
import type { EvidencePdfPreview, EvidencePreview } from "../../src/shared/preview";
import { api, messageOf } from "./api";
import { Button, IconButton, Spinner } from "./ui";
import { createPreviewPlan, matchPdfHighlights, PREVIEW_HEIGHT, PREVIEW_WIDTH, renderPreviewPage, type PreviewPlan } from "./preview-render";
import { historicalEvidencePreview, isUnavailableEvidence } from "./preview-history";

type PageImage = {
  url: string;
  width: number;
  height: number;
  highlights: EvidencePdfPreview["regions"];
  layoutHighlight: boolean;
  warning?: string;
  locating?: boolean;
};
const MAX_CACHED_PAGES = 8;
function previewWarning(value?: string): string | undefined {
  if (!value) return undefined;
  const labels: Record<string, string> = {
    PDF_PREVIEW_REGIONS_UNAVAILABLE: uiCopy("原文件页面已生成，暂未获取到可靠的位置标注；可切换规范排版预览。"),
    PDF_PREVIEW_OCR_UNAVAILABLE: uiCopy("此页面需要文字识别，目前无法确认命中位置；可切换规范排版预览。"),
    PDF_PREVIEW_REGIONS_TRUNCATED: uiCopy("页面内容较多，仅展示已确认的位置标注。"),
  };
  return labels[value] || (/^[A-Z][A-Z0-9_]+$/.test(value) ? uiCopy("原页位置标注暂不可用，可切换规范排版预览。") : value);
}

function pngBlob(base64: string): Blob {
  const bytes = atob(base64);
  const buffer = new Uint8Array(bytes.length);
  for (let index = 0; index < bytes.length; index++) buffer[index] = bytes.charCodeAt(index);
  return new Blob([buffer], { type: "image/png" });
}

export function EvidencePreviewPane({ evidence, excerpt, onSourceUnavailable }: {
  evidence: Evidence;
  excerpt: ReactNode;
  onSourceUnavailable?: (unavailable: boolean) => void;
}) {
  const [tab, setTab] = useState<"image" | "text">("text");
  const [previewRequested, setPreviewRequested] = useState(false);
  const [preview, setPreview] = useState<EvidencePreview>();
  const [plan, setPlan] = useState<PreviewPlan>();
  const [source, setSource] = useState<"original" | "layout">("layout");
  const [page, setPage] = useState(1);
  const [image, setImage] = useState<PageImage>();
  const [metadataError, setMetadataError] = useState("");
  const [imageError, setImageError] = useState("");
  const [loading, setLoading] = useState(false);
  const [zoom, setZoom] = useState(100);
  const [retry, setRetry] = useState(0);
  const [imageRetry, setImageRetry] = useState(0);
  const [historical, setHistorical] = useState(false);
  const sourceUnavailableCallback = useRef(onSourceUnavailable);
  sourceUnavailableCallback.current = onSourceUnavailable;
  const cache = useRef(new Map<string, PageImage>());
  const viewport = useRef<HTMLDivElement>(null);
  const revealedImage = useRef<string>();
  const mounted = useRef(true);
  const sourceIsPdf = preview?.format === "pdf";
  const pageCount = source === "original"
    ? Math.max(1, preview?.pageCount || preview?.pageEnd || preview?.pageStart || 1)
    : plan?.pages.length || 1;
  const firstPage = source === "original" ? preview?.previewPageStart || 1 : 1;
  const lastPage = source === "original" ? preview?.previewPageEnd || pageCount : pageCount;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      for (const entry of cache.current.values()) URL.revokeObjectURL(entry.url);
      cache.current.clear();
    };
  }, []);

  useEffect(() => {
    // Excerpts come from the search response. Opening a citation must neither
    // generate pictures nor start an OCR/render request before it is requested.
    if (!previewRequested) return;
    const controller = new AbortController();
    setMetadataError("");
    setPreview(undefined);
    setPlan(undefined);
    setImage(undefined);
    setHistorical(false);
    sourceUnavailableCallback.current?.(false);
    setLoading(true);
    (async () => {
      try {
        let result: EvidencePreview;
        let historicalSnapshot = false;
        try {
          result = await api<EvidencePreview>(`/evidence/${encodeURIComponent(evidence.id)}/preview`, { signal: controller.signal });
        } catch (error) {
          if (controller.signal.aborted) return;
          if (isUnavailableEvidence(error)) sourceUnavailableCallback.current?.(true);
          const saved = historicalEvidencePreview(evidence, error);
          if (!saved) throw error;
          result = saved;
          historicalSnapshot = true;
        }
        if (controller.signal.aborted) return;
        // Never display a stale revision under a newer citation's name.
        if (result.documentId !== evidence.documentId || result.revision !== evidence.revision) throw new Error(uiCopy("文档版本已更新，请重新检索后查看证据。"));
        const layout = createPreviewPlan(result);
        setPreview(result);
        setPlan(layout);
        setHistorical(historicalSnapshot);
        setSource("layout");
        setPage(Math.max(1, layout.pages.findIndex(page => page.hasHighlight) + 1));
      } catch (error) {
        if (!controller.signal.aborted) { setMetadataError(messageOf(error)); setLoading(false); }
      }
    })();
    return () => controller.abort();
  }, [previewRequested, evidence.id, evidence.documentId, evidence.revision, retry]);

  useEffect(() => {
    if (!preview || !plan) return;
    const controller = new AbortController();
    const key = `${evidence.id}:${evidence.revision}:${source}:${page}`;
    setImage(undefined);
    setImageError("");
    setLoading(true);
    const cached = cache.current.get(key);
    if (cached) {
      cache.current.delete(key);
      cache.current.set(key, cached);
      setImage(cached);
      setLoading(false);
      if (!cached.locating) return () => controller.abort();
    }
    (async () => {
      let objectUrl: string | undefined;
      try {
        let ready = cached;
        if (!ready) {
          let blob: Blob;
          let entry: Omit<PageImage, "url">;
          if (source === "original") {
            const pdf = await api<EvidencePdfPreview>(`/evidence/${encodeURIComponent(evidence.id)}/preview/pdf?page=${page}&locate=false`, { signal: controller.signal });
            if (controller.signal.aborted) return;
            if (pdf.page !== page || !Number.isInteger(pdf.width) || !Number.isInteger(pdf.height) || pdf.width <= 0 || pdf.height <= 0 || pdf.width * pdf.height > 4_000_000) throw new Error(uiCopy("原页图片尺寸异常，请查看规范排版预览。"));
            blob = pngBlob(pdf.imageBase64);
            entry = { width: pdf.width, height: pdf.height, highlights: matchPdfHighlights(preview, pdf), layoutHighlight: false, warning: previewWarning(pdf.warning) };
          } else {
            const layoutPage = plan.pages[page - 1];
            if (!layoutPage) throw new Error(uiCopy("未找到此预览页，请重新打开证据。"));
            blob = await renderPreviewPage(layoutPage, page - 1);
            entry = { width: PREVIEW_WIDTH, height: PREVIEW_HEIGHT, highlights: [], layoutHighlight: layoutPage.hasHighlight };
          }
          if (controller.signal.aborted || !mounted.current) return;
          objectUrl = URL.createObjectURL(blob);
          const canLocate = source === "original" && !entry.highlights.length && preview.blocks.some(block =>
            block.highlight && (!block.pageStart || page >= block.pageStart) && (!block.pageEnd || page <= block.pageEnd));
          ready = { ...entry, url: objectUrl, locating: canLocate, warning: canLocate ? undefined : entry.warning };
          cache.current.set(key, ready);
          objectUrl = undefined;
          while (cache.current.size > MAX_CACHED_PAGES) {
            const oldestKey = cache.current.keys().next().value!;
            const oldest = cache.current.get(oldestKey)!;
            URL.revokeObjectURL(oldest.url);
            cache.current.delete(oldestKey);
          }
          setImage(ready);
          setLoading(false);
        }
        // Source-page painting must not wait for legacy documents' OCR. The
        // optional second request only adds trusted boxes to the visible image.
        if (ready.locating) {
          try {
            const located = await api<EvidencePdfPreview>(`/evidence/${encodeURIComponent(evidence.id)}/preview/pdf?page=${page}&locate=true`, { signal: controller.signal });
            if (controller.signal.aborted || !mounted.current) return;
            if (located.page !== page || located.width !== ready.width || located.height !== ready.height) throw new Error(uiCopy("原页位置暂不可用"));
            const updated: PageImage = { ...ready, highlights: matchPdfHighlights(preview, located), locating: false, warning: previewWarning(located.warning) };
            cache.current.set(key, updated);
            setImage(updated);
          } catch {
            if (controller.signal.aborted || !mounted.current) return;
            const updated: PageImage = { ...ready, locating: false, warning: uiCopy("原文件页面已显示，命中位置暂未获取；可结合文字摘录或规范排版预览查看。") };
            cache.current.set(key, updated);
            setImage(updated);
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) setImageError(messageOf(error));
      } finally {
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [preview, plan, source, page, evidence.id, evidence.revision, imageRetry]);

  const showImage = () => {
    setTab("image");
    if (!previewRequested) { setLoading(true); setPreviewRequested(true); }
  };
  const changeSource = (value: "original" | "layout") => {
    if (source === value) return;
    setImage(undefined);
    setSource(value);
    setPage(value === "original" ? preview?.pageStart || 1 : Math.max(1, (plan?.pages.findIndex(page => page.hasHighlight) ?? 0) + 1));
    setZoom(100);
  };
  const changePage = (value: number) => {
    setImage(undefined);
    setPage(value);
    if (viewport.current) { viewport.current.scrollTop = 0; viewport.current.scrollLeft = 0; }
  };
  const retryImage = () => {
    const key = `${evidence.id}:${evidence.revision}:${source}:${page}`;
    const previous = cache.current.get(key);
    if (previous) URL.revokeObjectURL(previous.url);
    cache.current.delete(key);
    setImage(undefined);
    setImageRetry(value => value + 1);
  };
  const imageLoaded = () => {
    const container = viewport.current;
    if (!container || !image || revealedImage.current === image.url) return;
    const target = container.querySelector<HTMLElement>(".evidence-page-highlight");
    if (target) {
      container.scrollTop = Math.max(0, target.offsetTop - 70);
      revealedImage.current = image.url;
    }
  };
  // Legacy OCR adds boxes after the image's load event. Reveal the hit once
  // when it arrives, while preserving the same image and subsequent scrolling.
  useEffect(() => { if (tab === "image" && !loading) imageLoaded(); }, [image, tab, loading]);

  return (
    <section className="evidence-preview" aria-label={uiCopy("证据预览")}>
      <div className="evidence-preview-toolbar">
        <div className="evidence-preview-tabs" role="group" aria-label={uiCopy("证据查看方式")}>
          <Button variant="ghost" aria-pressed={tab === "text"} onClick={() => setTab("text")}><FileText size={15} />{uiCopy("文字摘录")}</Button>
          <Button variant="ghost" aria-pressed={tab === "image"} onClick={showImage}><ImageIcon size={15} />{uiCopy("图片预览")}</Button>
        </div>
        {tab === "image" && <span className="evidence-preview-legend"><i />{historical ? uiCopy("红色区域为保存的摘录") : uiCopy("红色区域为命中范围")}</span>}
      </div>
      {tab === "text" ? <div className="evidence-preview-text">{excerpt}</div> : (
        <>
          {preview && <div className="evidence-preview-controls">
            <div className="evidence-preview-source">
              {sourceIsPdf ? <>
                <button type="button" className={source === "layout" ? "is-active" : ""} aria-pressed={source === "layout"} onClick={() => changeSource("layout")}>{uiCopy("规范排版预览")}</button>
                <button type="button" className={source === "original" ? "is-active" : ""} aria-pressed={source === "original"} onClick={() => changeSource("original")}>{uiCopy("原文件页面")}</button>
              </> : <span>{historical ? uiCopy("历史摘录预览") : uiCopy("规范排版预览")}</span>}
            </div>
            <div className="evidence-preview-navigation">
              <IconButton label={uiCopy("上一页")} disabled={page <= firstPage || loading} onClick={() => changePage(page - 1)}><ChevronLeft size={16} /></IconButton>
              <span aria-live="polite">{page} / {pageCount}</span>
              <IconButton label={uiCopy("下一页")} disabled={page >= lastPage || loading} onClick={() => changePage(page + 1)}><ChevronRight size={16} /></IconButton>
              <span className="evidence-preview-divider" />
              <IconButton label={uiCopy("缩小图片")} disabled={zoom <= 75} onClick={() => setZoom(value => Math.max(75, value - 25))}><ZoomOut size={15} /></IconButton>
              <span className="evidence-preview-zoom">{zoom}%</span>
              <IconButton label={uiCopy("放大图片")} disabled={zoom >= 200} onClick={() => setZoom(value => Math.min(200, value + 25))}><ZoomIn size={15} /></IconButton>
              <IconButton label={uiCopy("适应宽度")} onClick={() => setZoom(100)}><Maximize2 size={14} /></IconButton>
            </div>
          </div>}
          {historical && preview ? <p className="evidence-preview-note" role="status">{uiCopy("原文件已移除或版本已更新，以下图片仅按此对话保存的文字摘录排版。")}</p> :
            source === "layout" && preview && <p className="evidence-preview-note">{uiCopy("根据文档内容生成图片，版式与原文件可能不同。")}{preview.blocks.some(block => block.highlight && block.kind === "table") ? uiCopy("红色标出命中表格范围。") : uiCopy("红色标出命中片段。")}</p>}
          {source === "original" && image?.locating && <p className="evidence-preview-note" role="status">{uiCopy("原文件页面已显示，正在补充命中位置标注…")}</p>}
          {source === "original" && image && !image.locating && !image.highlights.length && !image.warning && <p className="evidence-preview-note evidence-preview-warning">{uiCopy("原页位置未能确认，未标注不确定范围。")}<button type="button" onClick={() => changeSource("layout")}>{uiCopy("查看规范排版片段")}</button></p>}
          {source === "original" && image?.highlights.some(region => region.kind === "table") && <p className="evidence-preview-note">{uiCopy("已标出命中表格范围；对应问题的具体数值请结合文字摘录查看。")}</p>}
          {image?.warning && <p className="evidence-preview-note">{image.warning}</p>}
          <div className="evidence-preview-viewport" ref={viewport} aria-busy={loading}>
            {loading && <Spinner label={uiCopy("正在生成证据图片")} />}
            {(metadataError || imageError) && <div className="evidence-preview-error" role="alert">
              <ImageIcon size={28} />
              <p>{metadataError || imageError}</p>
              <div><Button variant="secondary" size="small" onClick={() => metadataError ? setRetry(value => value + 1) : retryImage()}><RefreshCw size={14} />{uiCopy("重试图片预览")}</Button>
                {sourceIsPdf && <Button variant="ghost" size="small" onClick={() => changeSource("layout")}>{uiCopy("查看规范排版预览")}</Button>}</div>
            </div>}
            {image && !loading && !metadataError && !imageError && <div className="evidence-page" style={{ width: `${zoom}%`, aspectRatio: `${image.width} / ${image.height}` }}>
              <img data-testid="evidence-preview-image" src={image.url} alt={uiCopy("{0} · {1}第 {2} 页{3}", evidence.filename, historical ? uiCopy("历史摘录预览") : source === "original" ? uiCopy("原文件") : uiCopy("规范排版"), page, image.layoutHighlight || image.highlights.length ? historical ? uiCopy("，红色区域为保存的摘录") : uiCopy("，红色区域为命中范围") : "")} onLoad={imageLoaded} onError={() => setImageError(uiCopy("证据图片显示失败，请重试。")) } draggable={false} />
              {image.highlights.map((region, index) => <span key={index} data-testid="evidence-preview-highlight" className="evidence-page-highlight" aria-label={region.kind === "table" ? uiCopy("命中表格范围") : uiCopy("命中片段范围")} style={{ left: `${region.box[0] * 100}%`, top: `${region.box[1] * 100}%`, width: `${region.box[2] * 100}%`, height: `${region.box[3] * 100}%` }} />)}
              {image.layoutHighlight && <span data-testid="evidence-preview-highlight" className="sr-only">{historical ? uiCopy("图片中的红色背景为保存的摘录") : uiCopy("图片中的红色背景为命中范围")}</span>}
            </div>}
          </div>
          {plan?.truncated && <p className="evidence-preview-note">{historical ? uiCopy("历史摘录内容较长，图片已限制展示范围；完整保存内容请查看文字摘录。") : uiCopy("预览内容较长，已限制展示范围；完整内容请打开原文件。")}</p>}
        </>
      )}
    </section>
  );
}
