"""Source-only zh/en structure tests; no models or optional dependencies."""
import unittest
from types import SimpleNamespace as Namespace

from app.parsers import normalize_docling_document


def paragraph(value, page=1, label="text"):
    return Namespace(label=label, text=value, prov=[Namespace(page_no=page)])


def table(page=1):
    rows = [[Namespace(text=value, column_header=index == 0) for value in values]
            for index, values in enumerate((("Pollutant", "Daily limit"), ("PM2.5", "75"))) ]
    return Namespace(label="table", data=Namespace(grid=rows), prov=[Namespace(page_no=page)],
                     caption_text=lambda _document: "Table 1 Emission limits")


def normalize(items):
    document = Namespace(iterate_items=lambda: ((item, 1) for item in items), pages={})
    return normalize_docling_document(document, "zh-en-fixture.pdf")


class TableNoteNormalizationTests(unittest.TestCase):
    def test_normalization_retains_valid_multi_page_source_geometry_without_changing_text_or_cells(self):
        item = table()
        item.prov = [
            Namespace(page_no=1, bbox=Namespace(l=10, t=20, r=90, b=80, coord_origin="TOPLEFT")),
            Namespace(page_no=2, bbox=Namespace(l=20, t=180, r=80, b=60, coord_origin="BOTTOMLEFT")),
            Namespace(page_no=2, bbox=Namespace(l=float("nan"), t=10, r=20, b=30, coord_origin="TOPLEFT")),
            Namespace(page_no=3, bbox=Namespace(l=0, t=0, r=10, b=10, coord_origin="TOPLEFT")),
        ]
        document = Namespace(iterate_items=lambda: iter([(item, 1)]), pages={
            1: Namespace(size=Namespace(width=100, height=100)),
            2: Namespace(size=Namespace(width=100, height=200)),
        })
        parsed = normalize_docling_document(document, "geometry.pdf")
        block = parsed["blocks"][0]
        self.assertEqual([location["page"] for location in block["sourceLocations"]], [1, 2])
        for actual, expected in zip(block["sourceLocations"][0]["box"], (0.1, 0.2, 0.8, 0.6)):
            self.assertAlmostEqual(actual, expected)
        for actual, expected in zip(block["sourceLocations"][1]["box"], (0.2, 0.1, 0.6, 0.6)):
            self.assertAlmostEqual(actual, expected)
        self.assertEqual(block["rows"][1], ["PM2.5", "75"])
        self.assertEqual(block["text"], "Table 1 Emission limits\nPollutant | Daily limit\nPM2.5 | 75")
        self.assertIn("v4-source-geometry", parsed["parserVersion"])
        self.assertNotIn("sourceLocations", normalize([paragraph("no geometry")])["blocks"][0])

    def test_chinese_and_english_note_prefixes_attach_without_losing_original_blocks(self):
        notes = ("注：单位为 mg/m3。", "注1：仅适用于本表。", "备注：保留原始单位。", "注释 2：不改变原文。",
                 "Note: Units are mg/m3.", "Notes: Values are daily averages.", "NOTE 1: Keep source precision.",
                 "note (2): Applies to the table above.", "Notes 3：Retain the original values.")
        for note in notes:
            with self.subTest(note=note):
                parsed = normalize([table(), paragraph(note)])
                self.assertEqual(parsed["blocks"][0]["notes"], [note])
                self.assertIn(note, parsed["blocks"][0]["text"])
                self.assertEqual(parsed["blocks"][1]["text"], note)
                self.assertEqual(parsed["fullText"].count(note), 1)
                self.assertEqual(parsed["blocks"][0]["rows"][1], ["PM2.5", "75"])

    def test_contiguous_mixed_language_notes_attach_to_nearest_table(self):
        first = table()
        second = table()
        notes = ["注：保留中文。", "Notes: Preserve English.", "Note 2: Keep all numbers."]
        parsed = normalize([first, second, *[paragraph(note) for note in notes]])
        self.assertEqual(parsed["blocks"][0]["notes"], [])
        self.assertEqual(parsed["blocks"][1]["notes"], notes)
        self.assertEqual(parsed["parserCapabilities"]["tableStructure"], True)

    def test_note_after_unrelated_paragraph_is_not_attached_to_distant_table(self):
        parsed = normalize([table(), paragraph("A separate explanation follows."), paragraph("Note: This explains the paragraph.")])
        self.assertEqual(parsed["blocks"][0]["notes"], [])
        self.assertIn("Note: This explains the paragraph.", parsed["fullText"])

    def test_heading_or_large_page_gap_prevents_note_leaking_to_previous_table(self):
        parsed = normalize([table(), paragraph("Other section", label="section_header"), paragraph("Note: Another section.")])
        self.assertEqual(parsed["blocks"][0]["notes"], [])
        parsed = normalize([table(page=1), paragraph("Notes: A different page.", page=4)])
        self.assertEqual(parsed["blocks"][0]["notes"], [])

    def test_list_notes_are_preserved_and_similar_words_are_not_classified_as_notes(self):
        parsed = normalize([table(), paragraph("NOTE: OCR can label a note as a list item.", label="list_item")])
        self.assertEqual(parsed["blocks"][0]["notes"], ["NOTE: OCR can label a note as a list item."])
        self.assertEqual(parsed["blocks"][1]["kind"], "list")
        for text in ("Notebook: This is a product name.", "Noteworthy: This is a paragraph.", "Notes about the experiment", "注入：这是正文。"):
            with self.subTest(text=text):
                self.assertEqual(normalize([table(), paragraph(text)])["blocks"][0]["notes"], [])


if __name__ == "__main__":
    unittest.main()
