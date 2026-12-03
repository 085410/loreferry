# Supported file formats

| Format | Upload | Text | OCR | Tables | Evidence location and limits |
| --- | --- | --- | --- | --- | --- |
| 📄 Native PDF | Yes | Yes | Selective on complex input | Docling on structural path | Physical page, original-page preview, boxes when reliable. Simple text path preserves paragraphs. |
| 📑 Scanned PDF | Yes | Recognized text | RapidOCR | Docling + TableFormer | Page and available provenance. Clear synthetic scan tested. Check numbers against the original. |
| 📝 DOCX | Yes | Mammoth | — | Basic table rows | Heading, section and original text. Physical pages and merged-cell semantics are unavailable. |
| 📘 Markdown (.md, .markdown) | Yes | Yes | — | GFM pipe tables | Heading, section and source passage. No physical pages. |
| 📃 TXT | Yes | Yes | — | — | Original passage. Text has no physical page map. |
| DOC, XLS/XLSX, PPT/PPTX, CSV, HTML, PNG, JPEG/JPG | Rejected | — | — | — | Not upload formats in this version. The DOCX converter's internal HTML representation does not enable HTML upload. |

Upload limit is 15 MiB per file. Password-protected and over-limit PDFs can fail. Complex PDFs require the private structure service. A successful upload acknowledges receipt. Indexed status confirms publication of the revision.
