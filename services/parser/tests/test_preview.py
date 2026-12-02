"""Preview geometry tests use source-generated PDFs; never download or initialize models."""
import base64
import importlib.util
import math
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace as NS
from unittest.mock import patch

from app.preview import bounded_regions, docling_regions, normalized_box, preview_pdf_page, PdfPreviewError


def document_with_boxes():
    bbox = NS(l=10, t=160, r=70, b=60, coord_origin="BOTTOMLEFT")
    table = NS(label="table", text="", prov=[NS(page_no=1, bbox=bbox)],
               caption_text=lambda _doc: "表1 测试表格", data=NS(grid=[
                   [NS(text="污染物", column_header=True), NS(text="值", column_header=True)],
                   [NS(text="PM2.5", column_header=False), NS(text="75", column_header=False)]]))
    paragraph = NS(label="text", text="原文段落", prov=[NS(page_no=1, bbox=NS(l=20, t=20, r=80, b=40, coord_origin="TOPLEFT"))])
    return NS(pages={1: NS(size=NS(width=100, height=200))}, iterate_items=lambda: iter([(paragraph, 1), (table, 1)]))


class GeometryTests(unittest.TestCase):
    def test_top_left_and_bottom_left_boxes_match_without_inventing_missing_geometry(self):
        self.assertEqual(normalized_box(10, 40, 70, 140, 100, 200), [0.1, 0.2, 0.6, 0.49999999999999994])
        box = normalized_box(10, 160, 70, 60, 100, 200, "BOTTOMLEFT")
        for actual, expected in zip(box, (0.1, 0.2, 0.6, 0.5)):
            self.assertAlmostEqual(actual, expected)
        for values in ((0, 0, 0, 0, 100, 200), (0, 0, 10, 10, 0, 200), (math.nan, 0, 1, 1, 100, 200)):
            self.assertIsNone(normalized_box(*values))
        self.assertEqual(normalized_box(-5, -10, 110, 210, 100, 200), [0.0, 0.0, 1.0, 1.0])

    def test_docling_table_regions_retain_source_cells_and_original_provenance(self):
        regions = docling_regions(document_with_boxes())
        self.assertEqual([region["kind"] for region in regions], ["table", "text"])
        self.assertIn("PM2.5 | 75", regions[0]["text"])
        self.assertIn("表1 测试表格", regions[0]["text"])
        for actual, expected in zip(regions[0]["box"], (0.1, 0.2, 0.6, 0.5)):
            self.assertAlmostEqual(actual, expected)
        missing = NS(pages={1: NS(size=NS(width=100, height=200))},
                     iterate_items=lambda: iter([(NS(label="text", text="无坐标", prov=[]), 1)]))
        self.assertEqual(docling_regions(missing), [])

    def test_region_limits_prioritize_tables_and_reject_invalid_boxes(self):
        regions = [{"kind": "text", "text": str(index), "box": [0.1, 0.1, 0.2, 0.2]} for index in range(2100)]
        regions.append({"kind": "table", "text": "源表", "box": [0.1, 0.1, 0.2, 0.2]})
        result = bounded_regions(regions)
        self.assertEqual(len(result), 2000)
        self.assertEqual(result[0]["kind"], "table")
        self.assertEqual(bounded_regions([{"kind": "text", "text": "bad", "box": [0, 0, 2, 1]}]), [])


HAS_PDF = bool(importlib.util.find_spec("pypdf") and importlib.util.find_spec("pypdfium2"))


@unittest.skipUnless(HAS_PDF, "requires existing parser image PDF dependencies")
class PdfPreviewTests(unittest.TestCase):
    def setUp(self):
        from pypdf import PdfReader, PdfWriter
        from tests.docling_pool_real_check import digital_pdf
        import io
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name)
        self.source = self.root / "source.pdf"
        writer = PdfWriter()
        reader = PdfReader(io.BytesIO(digital_pdf()))
        writer.add_page(reader.pages[0])
        writer.add_blank_page(width=612, height=792)
        with self.source.open("wb") as destination:
            writer.write(destination)
        writer.close()
        reader.close()
        self.original = self.source.read_bytes()

    def tearDown(self):
        self.assertEqual(self.source.read_bytes(), self.original)
        self.assertEqual(list(self.root.glob("loreferry-preview-page-*")), [])
        self.directory.cleanup()

    def check_image(self, result, page):
        self.assertEqual(result["version"], 1)
        self.assertEqual(result["page"], page)
        self.assertLessEqual(result["width"], 1600)
        self.assertLessEqual(result["width"] * result["height"], 4000000)
        self.assertTrue(base64.b64decode(result["imageBase64"]).startswith(b"\x89PNG\r\n\x1a\n"))

    def test_native_page_renders_without_running_docling(self):
        with patch("app.preview._docling_page_regions", side_effect=AssertionError("must not use OCR")):
            result = preview_pdf_page(self.source, "source.pdf", 1)
        self.check_image(result, 1)
        self.assertTrue(result["regions"])
        self.assertTrue(any("PM2.5" in region["text"] for region in result["regions"]))
        self.assertNotIn("warning", result)

    def test_only_the_requested_page_is_sent_to_geometry_conversion(self):
        from pypdf import PdfReader
        def convert(path):
            with PdfReader(path) as reader:
                self.assertEqual(len(reader.pages), 1)
                self.assertEqual(reader.pages[0].extract_text(), "")
            return docling_regions(document_with_boxes())
        with patch("app.preview._docling_page_regions", side_effect=convert):
            result = preview_pdf_page(self.source, "source.pdf", 2)
        self.check_image(result, 2)
        self.assertEqual(result["regions"][0]["kind"], "table")

    def test_failed_localization_keeps_image_and_never_returns_a_fake_box(self):
        with patch("app.preview._docling_page_regions", side_effect=RuntimeError("no source geometry")):
            result = preview_pdf_page(self.source, "source.pdf", 2)
        self.check_image(result, 2)
        self.assertEqual(result["regions"], [])
        self.assertEqual(result["warning"], "PDF_PREVIEW_REGIONS_UNAVAILABLE")

    def test_stored_geometry_preview_renders_without_native_location_or_docling(self):
        with patch("app.preview._native_regions", side_effect=AssertionError("must not locate")), \
                patch("app.preview._docling_page_regions", side_effect=AssertionError("must not initialize OCR")), \
                patch("app.preview._locate_scanned_page", side_effect=AssertionError("must not rewrite source page")):
            result = preview_pdf_page(self.source, "source.pdf", 2, locate=False)
        self.check_image(result, 2)
        self.assertEqual(result["regions"], [])
        self.assertNotIn("warning", result)

    def test_encrypted_pdf_and_page_limit_preserve_public_error_codes(self):
        from pypdf import PdfWriter
        writer = PdfWriter()
        writer.add_blank_page(width=612, height=792)
        writer.encrypt("private-test-password")
        encrypted = self.root / "encrypted.pdf"
        with encrypted.open("wb") as destination:
            writer.write(destination)
        writer.close()
        with self.assertRaises(PdfPreviewError) as error:
            preview_pdf_page(encrypted, "encrypted.pdf", 1, locate=False)
        self.assertEqual(error.exception.code, "PDF_PASSWORD_PROTECTED")
        with patch("app.preview.MAX_PDF_PAGES", 1):
            with self.assertRaises(PdfPreviewError) as error:
                preview_pdf_page(self.source, "source.pdf", 1, locate=False)
        self.assertEqual(error.exception.code, "PDF_TOO_MANY_PAGES")

    def test_invalid_page_numbers_are_rejected(self):
        for page in (0, -1, True, 3):
            with self.assertRaises(PdfPreviewError) as error:
                preview_pdf_page(self.source, "source.pdf", page)
            self.assertEqual(error.exception.code, "PDF_PAGE_INVALID")


if __name__ == "__main__":
    unittest.main()
