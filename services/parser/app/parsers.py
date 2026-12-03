# Adapted independently from RateChat Plus / LibreChat; see LICENSE.upstream.
"""Private structured document parsers used by Knowledge ingestion."""

import re
import os
import gc
from pathlib import Path
from app.preview import normalized_box

from app.docling_models import (
    DoclingModelsNotReadyError,
    get_docling_artifacts_path,
    require_docling_models_ready,
)


DOCLING_PARSER_VERSION = "docling-2.126-rapidocr-document-intelligence-v4-source-geometry"


def _label(item):
    value = getattr(item, "label", "")
    return str(getattr(value, "value", value)).lower()


def _text(item):
    value = getattr(item, "text", "")
    return value.strip() if isinstance(value, str) else ""


def _page_range(item):
    pages = []
    for provenance in getattr(item, "prov", []) or []:
        page = getattr(provenance, "page_no", None)
        if type(page) is int and page > 0:
            pages.append(page)
    if not pages:
        return None, None
    return min(pages), max(pages)


def _page_size(document, page_no):
    pages = getattr(document, "pages", {})
    page = pages.get(page_no) if isinstance(pages, dict) else None
    size = getattr(page, "size", None)
    width = getattr(size, "width", None)
    height = getattr(size, "height", None)
    if (
        isinstance(width, (int, float))
        and width > 0
        and isinstance(height, (int, float))
        and height > 0
    ):
        return float(width), float(height)
    return None


def _source_locations(item, document):
    locations, seen = [], set()
    for provenance in getattr(item, "prov", []) or []:
        page = getattr(provenance, "page_no", None)
        if type(page) is not int or page < 1:
            continue
        size, bbox = _page_size(document, page), getattr(provenance, "bbox", None)
        if size is None or bbox is None:
            continue
        box = normalized_box(getattr(bbox, "l", None), getattr(bbox, "t", None),
                             getattr(bbox, "r", None), getattr(bbox, "b", None), *size,
                             getattr(bbox, "coord_origin", "TOPLEFT"))
        if box is None or (page, *box) in seen:
            continue
        seen.add((page, *box))
        locations.append({"page": page, "box": box})
        if len(locations) >= 2000:
            break
    return locations


def _fixed_position_signature(item, document):
    provenance = getattr(item, "prov", []) or []
    if len(provenance) != 1:
        return None
    page_no = getattr(provenance[0], "page_no", None)
    bbox = getattr(provenance[0], "bbox", None)
    size = _page_size(document, page_no)
    if type(page_no) is not int or bbox is None or size is None:
        return None
    coordinates = [getattr(bbox, name, None) for name in ("l", "t", "r", "b")]
    if not all(isinstance(value, (int, float)) for value in coordinates):
        return None
    width, height = size
    center_x = (coordinates[0] + coordinates[2]) / 2 / width
    center_y = (coordinates[1] + coordinates[3]) / 2 / height
    return page_no, round(center_x * 20), round(center_y * 20)


def _has_central_watermark_geometry(item, document):
    provenance = getattr(item, "prov", []) or []
    if len(provenance) != 1:
        return False
    page_no = getattr(provenance[0], "page_no", None)
    bbox = getattr(provenance[0], "bbox", None)
    size = _page_size(document, page_no)
    if bbox is None or size is None:
        return False
    coordinates = [getattr(bbox, name, None) for name in ("l", "t", "r", "b")]
    if not all(isinstance(value, (int, float)) for value in coordinates):
        return False
    width, height = size
    relative_width = abs(coordinates[2] - coordinates[0]) / width
    relative_height = abs(coordinates[1] - coordinates[3]) / height
    center_x = (coordinates[0] + coordinates[2]) / 2 / width
    center_y = (coordinates[1] + coordinates[3]) / 2 / height
    return (
        0.15 <= center_x <= 0.85
        and 0.15 <= center_y <= 0.85
        and (relative_width >= 0.25 or relative_height >= 0.12)
    )


def _repeated_fixed_noise(items, document):
    """Find only short, non-structural text repeated at the same page position."""
    candidates = {}
    pages = getattr(document, "pages", {})
    document_pages = {
        page_no
        for page_no in (pages.keys() if isinstance(pages, dict) else [])
        if type(page_no) is int and page_no > 0
    }
    for item, _hierarchy_level in items:
        page_start, page_end = _page_range(item)
        if page_start is not None and page_end is not None:
            document_pages.update(range(page_start, page_end + 1))
        label = _label(item)
        value = _text(item)
        plain_candidate = label in ("text", "paragraph", "page_header", "page_footer")
        structured_watermark = (
            label in ("title", "section_header")
            and _has_central_watermark_geometry(item, document)
        )
        if not plain_candidate and not structured_watermark:
            continue
        normalized = re.sub(r"\s+", " ", value).strip().casefold()
        if not normalized or len(normalized) > 48:
            continue
        position = _fixed_position_signature(item, document)
        if position is None:
            continue
        page_no, x_bucket, y_bucket = position
        key = (normalized, x_bucket, y_bucket)
        candidates.setdefault(key, {"pages": set(), "items": set()})
        candidates[key]["pages"].add(page_no)
        candidates[key]["items"].add(id(item))

    page_count = len(document_pages)
    if page_count < 4:
        return set()
    minimum_pages = max(4, (page_count * 3 + 4) // 5)
    return {
        item_id
        for candidate in candidates.values()
        if len(candidate["pages"]) >= minimum_pages
        for item_id in candidate["items"]
    }


def _caption(item, document):
    caption_text = getattr(item, "caption_text", None)
    if callable(caption_text):
        try:
            value = caption_text(document)
            if isinstance(value, str) and value.strip():
                return value.strip()
        except (AttributeError, TypeError, ValueError):
            pass
    return ""


def _table_rows(item):
    data = getattr(item, "data", None)
    grid = getattr(data, "grid", None)
    if not isinstance(grid, list):
        return [], 0
    rows = []
    header_rows = 0
    for row_index, row in enumerate(grid):
        if not isinstance(row, list):
            continue
        values = []
        is_header = False
        for cell in row:
            value = getattr(cell, "text", "")
            values.append(value.strip() if isinstance(value, str) else "")
            is_header = is_header or getattr(cell, "column_header", False) is True
        rows.append(values)
        if row_index == header_rows and is_header:
            header_rows += 1
    return rows, header_rows


def _serialize_table(caption, rows, notes):
    lines = []
    if caption:
        lines.append(caption)
    lines.extend(" | ".join(row) for row in rows)
    lines.extend(notes)
    return "\n".join(lines)


_TABLE_NOTE_PREFIX = re.compile(
    r"^(?:[注註](?:[释釋])?|[备備][注註]|notes?)(?:\s*\d+|\s*\(\s*\d+\s*\))?[：:]",
    re.IGNORECASE,
)


def _is_table_note(value):
    return bool(_TABLE_NOTE_PREFIX.match(value.lstrip()))


def normalize_docling_document(document, filename, ocr_metadata=None):
    """Normalize Docling's typed document tree without fabricating structure."""
    ocr_metadata = ocr_metadata or {}
    document_items = list(document.iterate_items())
    ignored_noise = _repeated_fixed_noise(document_items, document)
    blocks = []
    heading_path = []
    section_id = "section-0"
    full_parts = []
    max_page = 0

    for item, hierarchy_level in document_items:
        if id(item) in ignored_noise:
            continue
        label = _label(item)
        value = _text(item)
        page_start, page_end = _page_range(item)
        if page_end:
            max_page = max(max_page, page_end)

        if label in ("title", "section_header"):
            item_level = getattr(item, "level", None)
            depth = item_level if type(item_level) is int and item_level > 0 else hierarchy_level
            depth = max(1, min(6, depth if type(depth) is int else 1))
            if not value:
                continue
            heading_path = heading_path[: depth - 1] + [value]
            section_id = f"section-{len(blocks) + 1}"
            kind = "heading"
            extra = {"headingLevel": depth}
        elif label == "table":
            rows, header_rows = _table_rows(item)
            caption = _caption(item, document)
            if not rows:
                continue
            kind = "table"
            value = _serialize_table(caption, rows, [])
            extra = {
                "tableId": f"table-{len(blocks)}",
                "caption": caption,
                "rows": rows,
                "headerRows": header_rows,
                "notes": [],
            }
        elif label in ("list_item", "list"):
            if not value:
                continue
            kind = "list"
            extra = {}
        elif label in ("code", "formula"):
            if not value:
                continue
            kind = "code"
            extra = {}
        else:
            if not value:
                continue
            kind = "paragraph"
            extra = {}

        # Preserve table notes as table metadata as well as their original text
        # block. This is deterministic source structure, never LLM inference.
        if kind in ("paragraph", "list") and _is_table_note(value):
            for previous in reversed(blocks):
                if previous["sectionId"] != section_id:
                    break
                if previous["kind"] == "table":
                    previous_page = previous.get("pageEnd")
                    if page_start is not None and previous_page is not None and page_start > previous_page + 1:
                        break
                    previous["notes"].append(value)
                    previous["text"] = _serialize_table(
                        previous.get("caption", ""), previous["rows"], previous["notes"]
                    )
                    break
                # Only a contiguous note chain belongs to this table. Do not
                # steal a general Note: paragraph from later in the section.
                if previous["kind"] not in ("paragraph", "list") or not _is_table_note(previous["text"]):
                    break

        start = sum(len(part) + 2 for part in full_parts)
        block = {
            "id": f"block-{len(blocks)}",
            "text": value,
            "kind": kind,
            "order": len(blocks),
            "sectionId": section_id,
            "sectionPath": list(heading_path),
            "start": start,
            "end": start + len(value),
            "sourceLocation": {},
            **extra,
        }
        if page_start is not None:
            block.update(
                {
                    "page": page_start,
                    "pageStart": page_start,
                    "pageEnd": page_end,
                    "sourceLocation": {"pageStart": page_start, "pageEnd": page_end},
                }
            )
        locations = _source_locations(item, document)
        if locations:
            block["sourceLocations"] = locations
        blocks.append(block)
        full_parts.append(value)

    full_text = "\n\n".join(full_parts)
    sections = {}
    for block in blocks:
        section = sections.setdefault(
            block["sectionId"],
            {
                "id": block["sectionId"],
                "headingPath": list(block["sectionPath"]),
                "blockIds": [],
            },
        )
        section["blockIds"].append(block["id"])
        if "pageStart" in block:
            section["pageStart"] = min(
                section.get("pageStart", block["pageStart"]), block["pageStart"]
            )
            section["pageEnd"] = max(
                section.get("pageEnd", block["pageEnd"]), block["pageEnd"]
            )

    parsed = {
        "title": filename,
        "text": full_text,
        "fullText": full_text,
        "sourceHash": "",
        "parserName": "docling",
        "parserVersion": DOCLING_PARSER_VERSION,
        "parserCapabilities": {
            "headings": True,
            "lists": True,
            "code": True,
            "physicalPages": True,
            "tableStructure": True,
            "ocrUsed": ocr_metadata.get("ocrUsed", False),
            "ocrPageCount": ocr_metadata.get("ocrPageCount", 0),
            "nativeTextPageCount": ocr_metadata.get("nativeTextPageCount", 0),
        },
        "capabilities": ["paragraphs", "headings", "lists", "code", "physicalPages", "tables"],
        "limitations": [],
        "blocks": blocks,
        "sections": list(sections.values()),
    }
    page_count = max(max_page, ocr_metadata.get("pageCount", 0))
    if page_count:
        parsed["pageCount"] = page_count
    if ocr_metadata.get("ocrUsed"):
        parsed["capabilities"].append("ocr")
    return parsed


class DoclingParserError(RuntimeError):
    def __init__(self, code, stage, error_type):
        self.code = code
        self.stage = stage
        self.error_type = error_type
        super().__init__(code)


def _build_docling_converter(artifacts_path):
    from docling.datamodel.base_models import InputFormat
    from docling.datamodel.pipeline_options import (
        AcceleratorOptions,
        OcrMode,
        PdfPipelineOptions,
        RapidOcrOptions,
        TableFormerMode,
    )
    from docling.document_converter import DocumentConverter, PdfFormatOption
    from docling.pipeline.standard_pdf_pipeline import StandardPdfPipeline

    # Docling 2.126 releases parsed_page (and its OCR cells) before convert()
    # returns. Capture only two booleans per page before that release rather
    # than retaining page images/cells for an entire large document.
    page_sources = {}

    class LoreFerryPdfPipeline(StandardPdfPipeline):
        def _release_page_resources(self, item):
            page = item.payload
            if page is not None:
                cells = getattr(page, "cells", []) or []
                ocr = False
                native = False
                for cell in cells:
                    if not str(getattr(cell, "text", "")).strip():
                        continue
                    if getattr(cell, "from_ocr", False) is True:
                        ocr = True
                    else:
                        native = True
                previous = page_sources.get(page.page_no, (False, False))
                page_sources[page.page_no] = (previous[0] or ocr, previous[1] or native)
            return super()._release_page_resources(item)

    worker_threads = max(1, int(os.getenv("RAG_PDF_WORKER_THREADS", "2")))
    options = PdfPipelineOptions()
    options.document_timeout = max(10, min(1800, int(os.getenv("LOREFERRY_PDF_TIMEOUT_SECONDS", "1200"))))
    options.accelerator_options = AcceleratorOptions(num_threads=worker_threads)
    # DEFAULT is Docling's PDF-aware mode: native PDF cells remain authoritative,
    # while OCR is restricted to layout regions that lack usable native text.
    options.do_ocr = True
    options.ocr_options = RapidOcrOptions(
        backend="onnxruntime",
        lang=["ch"],
        mode=OcrMode.DEFAULT,
        # Docling already forwards AcceleratorOptions to OCR intra-op threads.
        # Also bound ORT inter-op explicitly rather than leaving its automatic
        # setting; these are per-session inference budgets, not a process-wide
        # cap on Python, PDF backend or model pipeline helper threads.
        rapidocr_params={
            "EngineConfig.onnxruntime.intra_op_num_threads": worker_threads,
            "EngineConfig.onnxruntime.inter_op_num_threads": worker_threads,
        },
    )
    options.do_table_structure = True
    options.table_structure_options.do_cell_matching = True
    options.table_structure_options.mode = TableFormerMode.ACCURATE
    options.artifacts_path = artifacts_path
    converter = DocumentConverter(
        allowed_formats=[InputFormat.PDF],
        format_options={InputFormat.PDF: PdfFormatOption(
            pipeline_cls=LoreFerryPdfPipeline,
            pipeline_options=options,
        )}
    )
    converter._loreferry_page_sources = page_sources
    converter.initialize_pipeline(InputFormat.PDF)
    return converter


def _conversion_page_values(result):
    pages = getattr(result, "pages", [])
    return list(pages.values()) if isinstance(pages, dict) else list(pages or [])


def _ocr_usage(result, page_sources=None):
    ocr_pages = set()
    native_pages = set()
    pages = _conversion_page_values(result)
    for index, page in enumerate(pages, start=1):
        page_no = getattr(page, "page_no", index)
        page_no = page_no if type(page_no) is int and page_no > 0 else index
        captured = (page_sources or {}).get(page_no)
        if captured is not None:
            if captured[0]:
                ocr_pages.add(page_no)
            if captured[1]:
                native_pages.add(page_no)
            continue
        for cell in getattr(page, "cells", []) or []:
            text = getattr(cell, "text", "")
            if not isinstance(text, str) or not text.strip():
                continue
            if getattr(cell, "from_ocr", False) is True:
                ocr_pages.add(page_no)
            else:
                native_pages.add(page_no)
    return {
        "ocrUsed": bool(ocr_pages),
        "ocrPageCount": len(ocr_pages),
        "nativeTextPageCount": len(native_pages),
        "pageCount": len(pages),
    }


def _is_ocr_error(error):
    details = f"{type(error).__module__} {type(error).__name__} {error}".lower()
    return any(token in details for token in ("rapidocr", "onnxruntime", "ocr"))


def _conversion_has_ocr_error(result):
    for error in getattr(result, "errors", []) or []:
        details = " ".join(
            str(getattr(error, name, ""))
            for name in ("component_type", "module_name", "error_message")
        ).lower()
        if any(token in details for token in ("rapidocr", "onnxruntime", "ocr")):
            return True
    return False


_reusable_converter = None


def get_reusable_docling_converter():
    """One converter per sequential worker process; model downloads stay disabled."""
    global _reusable_converter
    if _reusable_converter is not None:
        return _reusable_converter
    artifacts_path = get_docling_artifacts_path()
    require_docling_models_ready(artifacts_path)
    try:
        _reusable_converter = _build_docling_converter(artifacts_path)
        return _reusable_converter
    except ImportError as error:
        if not _is_ocr_error(error):
            raise
        raise DoclingParserError(
            "OCR_UNAVAILABLE", "ocr_model_init", type(error).__name__
        ) from error
    except Exception as error:
        raise DoclingParserError(
            "OCR_UNAVAILABLE" if _is_ocr_error(error) else "DOCLING_MODEL_INIT_FAILED",
            "ocr_model_init" if _is_ocr_error(error) else "model_init",
            type(error).__name__,
        ) from error


def parse_pdf_with_docling(file_path, filename):
    """Reuse models, but retain no text, images, cells or OCR flags between files."""
    converter = get_reusable_docling_converter()
    page_sources = getattr(converter, "_loreferry_page_sources", {})
    page_sources.clear()
    try:
        return _convert_pdf_with_docling(converter, file_path, filename)
    finally:
        page_sources.clear()
        # Conversion results/backends may contain cycles; model weights remain
        # owned by the converter, while per-file objects can be collected now.
        gc.collect()


def _convert_pdf_with_docling(converter, file_path, filename):
    try:
        result = converter.convert(
            Path(file_path),
            max_num_pages=max(1, min(2000, int(os.getenv("LOREFERRY_PDF_MAX_PAGES", "500")))),
            max_file_size=15 * 1024 * 1024,
        )
    except Exception as error:
        raise DoclingParserError(
            "OCR_FAILED" if _is_ocr_error(error) else "DOCLING_PARSE_FAILED",
            "ocr" if _is_ocr_error(error) else "parse",
            type(error).__name__,
        ) from error
    try:
        parsed = normalize_docling_document(
            result.document,
            filename,
            _ocr_usage(result, getattr(converter, "_loreferry_page_sources", None)),
        )
        if not parsed["fullText"].strip():
            raise DoclingParserError(
                "OCR_FAILED" if _conversion_has_ocr_error(result) else "OCR_EMPTY_RESULT",
                "ocr",
                "EmptyDocument",
            )
        return parsed
    except DoclingParserError:
        raise
    except Exception as error:
        raise DoclingParserError(
            "DOCLING_TABLE_STRUCTURE_FAILED", "table_structure", type(error).__name__
        ) from error
