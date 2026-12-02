"""Private, one-page image/geometry previews. Never changes retrieval artifacts."""
import base64
import gc
import io
import math
import tempfile
from pathlib import Path


MAX_PDF_BYTES = 15 * 1024 * 1024
MAX_PDF_PAGES = 500
MAX_REGIONS = 2000
MAX_REGION_TEXT_BYTES = 1024 * 1024
MAX_PNG_BYTES = 8 * 1024 * 1024


class PdfPreviewError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code
        self.stage = "preview"


def normalized_box(left, top, right, bottom, width, height, origin="TOPLEFT"):
    values = (left, top, right, bottom, width, height)
    if any(not isinstance(value, (int, float)) or not math.isfinite(value) for value in values) or width <= 0 or height <= 0:
        return None
    x0, x1 = sorted((left / width, right / width))
    if str(getattr(origin, "value", origin)).upper() == "BOTTOMLEFT":
        y0, y1 = sorted((1 - top / height, 1 - bottom / height))
    else:
        y0, y1 = sorted((top / height, bottom / height))
    x0, y0, x1, y1 = max(0.0, x0), max(0.0, y0), min(1.0, x1), min(1.0, y1)
    if x1 <= x0 or y1 <= y0:
        return None
    return [x0, y0, x1 - x0, y1 - y0]


def bounded_regions(regions):
    result, text_bytes = [], 0
    for region in sorted(regions, key=lambda item: item.get("kind") != "table"):
        text = str(region.get("text", ""))[:24000].strip()
        box = region.get("box")
        if not text or region.get("kind") not in ("table", "text") or not isinstance(box, list) or len(box) != 4:
            continue
        if any(not isinstance(value, (int, float)) or not math.isfinite(value) for value in box):
            continue
        if min(box) < 0 or box[2] <= 0 or box[3] <= 0 or box[0] + box[2] > 1.000001 or box[1] + box[3] > 1.000001:
            continue
        length = len(text.encode("utf-8"))
        if text_bytes + length > MAX_REGION_TEXT_BYTES:
            continue
        result.append({"kind": region["kind"], "text": text, "box": box})
        text_bytes += length
        if len(result) == MAX_REGIONS:
            break
    return result


def docling_regions(document):
    """Read original Docling provenance before normalization discards geometry."""
    from app.parsers import _caption, _label, _page_size, _serialize_table, _table_rows, _text
    regions = []
    for item, _level in document.iterate_items():
        label = _label(item)
        if label == "picture":
            continue
        kind = "table" if label == "table" else "text"
        if kind == "table":
            rows, _headers = _table_rows(item)
            text = _serialize_table(_caption(item, document), rows, []) if rows else _text(item)
        else:
            text = _text(item)
        if not text:
            continue
        for provenance in getattr(item, "prov", []) or []:
            # The converter sees exactly one extracted source page.
            if getattr(provenance, "page_no", None) != 1:
                continue
            size = _page_size(document, 1)
            bbox = getattr(provenance, "bbox", None)
            if size is None or bbox is None:
                continue
            box = normalized_box(getattr(bbox, "l", None), getattr(bbox, "t", None),
                                 getattr(bbox, "r", None), getattr(bbox, "b", None), *size,
                                 getattr(bbox, "coord_origin", "TOPLEFT"))
            if box:
                regions.append({"kind": kind, "text": text, "box": box})
    return bounded_regions(regions)


def _native_regions(page):
    # PDFium text rectangles use unrotated bottom-left PDF coordinates. For
    # rotated/cropped pages let Docling provide display-aware provenance.
    width, height = page.get_size()
    crop = page.get_cropbox()
    if page.get_rotation() or any(abs(value) > 0.01 for value in crop[:2]):
        return []
    text_page = page.get_textpage()
    try:
        if text_page.count_chars() > 200000:
            return []
        regions = []
        for index in range(min(text_page.count_rects(), MAX_REGIONS)):
            left, bottom, right, top = text_page.get_rect(index)
            box = normalized_box(left, top, right, bottom, width, height, "BOTTOMLEFT")
            text = text_page.get_text_bounded(left=left, bottom=bottom, right=right, top=top).strip()
            if box and text:
                regions.append({"kind": "text", "text": text, "box": box})
        return bounded_regions(regions)
    finally:
        text_page.close()


def _docling_page_regions(single_page):
    from app.parsers import get_reusable_docling_converter
    converter = get_reusable_docling_converter()
    sources = getattr(converter, "_loreferry_page_sources", {})
    sources.clear()
    try:
        result = converter.convert(Path(single_page), max_num_pages=1, max_file_size=MAX_PDF_BYTES)
        return docling_regions(result.document)
    finally:
        sources.clear()
        gc.collect()


def _render_page(page):
    width, height = page.get_size()
    if not all(math.isfinite(value) and value > 0 for value in (width, height)):
        raise PdfPreviewError("PDF_PREVIEW_INVALID_PAGE_SIZE")
    scale = min(1600 / width, 3990 / height, math.sqrt(3990000 / (width * height)))
    bitmap = page.render(scale=scale)
    image = bitmap.to_pil()
    try:
        for _attempt in range(6):
            output = io.BytesIO()
            # Preview images are private UI assets. A light lossless compression
            # pass is much cheaper than Pillow's default on scanned PDF pages.
            image.save(output, format="PNG", compress_level=2, optimize=False)
            if output.tell() <= MAX_PNG_BYTES:
                return image.width, image.height, base64.b64encode(output.getvalue()).decode("ascii")
            from PIL import Image
            resized = image.resize((max(1, int(image.width * 0.8)), max(1, int(image.height * 0.8))), Image.Resampling.LANCZOS)
            image.close()
            image = resized
        raise PdfPreviewError("PDF_PREVIEW_IMAGE_TOO_LARGE")
    finally:
        image.close()
        bitmap.close()


def _locate_scanned_page(source_path, page_number):
    """Isolate a page only when OCR is needed, never for a plain image render."""
    from pypdf import PdfReader, PdfWriter
    with PdfReader(source_path, strict=False) as reader:
        if reader.is_encrypted and not reader.decrypt(""):
            raise PdfPreviewError("PDF_PASSWORD_PROTECTED")
        with tempfile.TemporaryDirectory(prefix="loreferry-preview-page-", dir=source_path.parent) as directory:
            single_page = Path(directory) / "page.pdf"
            writer = PdfWriter()
            try:
                writer.add_page(reader.pages[page_number - 1])
                with single_page.open("wb") as destination:
                    writer.write(destination)
            finally:
                writer.close()
            return _docling_page_regions(single_page)


def preview_pdf_page(source_path, filename, page_number, *, locate=True):
    """Render one source page directly; neither original nor index files change."""
    import pypdfium2 as pdfium
    source_path = Path(source_path)
    if source_path.stat().st_size > MAX_PDF_BYTES:
        raise PdfPreviewError("DOCUMENT_TOO_LARGE")
    if isinstance(page_number, bool) or not isinstance(page_number, int) or page_number < 1:
        raise PdfPreviewError("PDF_PAGE_INVALID")
    try:
        try:
            pdf = pdfium.PdfDocument(source_path)
        except pdfium.PdfiumError as error:
            if getattr(error, "err_code", None) == pdfium.raw.FPDF_ERR_PASSWORD:
                raise PdfPreviewError("PDF_PASSWORD_PROTECTED") from None
            raise
        try:
            if len(pdf) > MAX_PDF_PAGES:
                raise PdfPreviewError("PDF_TOO_MANY_PAGES")
            if page_number > len(pdf):
                raise PdfPreviewError("PDF_PAGE_INVALID")
            page = pdf[page_number - 1]
            try:
                width, height, image = _render_page(page)
                regions = []
                if locate:
                    try:
                        regions = _native_regions(page)
                    except Exception:
                        pass
            finally:
                page.close()
        finally:
            pdf.close()
        warning = None
        if locate and sum(len(region["text"]) for region in regions) < 24:
            try:
                regions = _locate_scanned_page(source_path, page_number)
                if not regions:
                    warning = "PDF_PREVIEW_REGIONS_UNAVAILABLE"
            except Exception:
                # A valid image remains useful; never invent a hit rectangle.
                regions = []
                warning = "PDF_PREVIEW_REGIONS_UNAVAILABLE"
        result = {"version": 1, "page": page_number, "width": width, "height": height,
                  "imageBase64": image, "regions": regions}
        if warning:
            result["warning"] = warning
        return result
    except PdfPreviewError:
        raise
    except Exception as error:
        raise PdfPreviewError("PDF_PREVIEW_FAILED") from error
