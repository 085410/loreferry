"""Offline zh/en OCR smoke check; no service ports, network or business data.

Run in the existing parser image, with LOREFERRY_TEST_CJK_FONT pointing to an
existing locally mounted CJK font. This script does not download fonts/models.
"""
import asyncio
import gc
import os
import string
import tempfile
import zlib
from pathlib import Path

from app.docling_workers import DoclingWorkerIdentity, DoclingWorkerRegistry
from docling_pool_real_check import pdf_file, stream


def dictionary_capability():
    import onnxruntime as ort
    model = Path(os.environ.get("LOREFERRY_DOCLING_MODELS_PATH", "/models/docling-artifacts")) / "RapidOcr" / "PP-OCRv6_rec_small.onnx"
    options = ort.SessionOptions()
    options.intra_op_num_threads = options.inter_op_num_threads = 1
    session = ort.InferenceSession(str(model), sess_options=options, providers=["CPUExecutionProvider"])
    characters = session.get_modelmeta().custom_metadata_map["character"].splitlines()
    required = string.ascii_letters + string.digits + "中文污染排放监测限值企业μ³℃"
    missing = [value for value in required if value not in characters]
    assert not missing, missing
    print({"recognizerDictionaryEntries": len(characters), "asciiLettersDigitsAndChineseSamplePresent": True}, flush=True)
    del session
    gc.collect()


def scanned_pdf(mixed):
    from PIL import Image, ImageDraw, ImageFont
    image = Image.new("RGB", (1600, 2000), "white")
    draw = ImageDraw.Draw(image)
    if mixed:
        font_path = os.environ.get("LOREFERRY_TEST_CJK_FONT", "")
        if not font_path or not Path(font_path).is_file():
            raise RuntimeError("Mount an existing CJK font and set LOREFERRY_TEST_CJK_FONT; no download is performed")
        font = ImageFont.truetype(font_path, 36)
        heading = ImageFont.truetype(font_path, 46)
    else:
        latin_font = os.environ.get("LOREFERRY_TEST_LATIN_FONT", "")
        if not latin_font or not Path(latin_font).is_file():
            raise RuntimeError("Mount an existing Latin font and set LOREFERRY_TEST_LATIN_FONT; no download is performed")
        font = ImageFont.truetype(latin_font, 36)
        heading = ImageFont.truetype(latin_font, 46)
    draw.text((80, 90), "企业排放监测记录 Emission Monitoring" if mixed else "Emission Monitoring Report", font=heading, fill="black")
    draw.text((80, 210), "监测日期 Monitoring date: 2026-10-27" if mixed else "Monitoring date: 2026-10-27", font=font, fill="black")
    for y in (360, 450, 540, 630):
        draw.line((80, y, 1520, y), fill="black", width=3)
    for x in (80, 560, 1040, 1520):
        draw.line((x, 360, x, 630), fill="black", width=3)
    headers = ("污染物 Pollutant", "日均值 Daily", "年均值 Annual") if mixed else ("Pollutant", "Daily average", "Annual average")
    for row, values in enumerate((headers, ("PM2.5", "75", "35"), ("SO2", "150", "60"))):
        for column, value in enumerate(values):
            draw.text(((100, 580, 1060)[column], 380 + row * 90), value, font=font, fill="black")
    if mixed:
        draw.text((80, 690), "注：浓度单位 mg/m3。", font=font, fill="black")
    draw.text((80, 750 if mixed else 690), "Notes: Keep original values and units.", font=font, fill="black")
    pixels = zlib.compress(image.tobytes())
    return pdf_file([b"<< /Type /Catalog /Pages 2 0 R >>", b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
                     b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 640 800] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>",
                     stream(pixels, "/Type /XObject /Subtype /Image /Width 1600 /Height 2000 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode"),
                     stream(b"q 640 0 0 800 0 0 cm /Im0 Do Q")])


async def main():
    dictionary_capability()
    registry = DoclingWorkerRegistry(max_workers=1)
    try:
        with tempfile.TemporaryDirectory(prefix="loreferry-zh-en-ocr-") as directory:
            root = Path(directory)
            for index, mixed in enumerate((False, True)):
                filename = "mixed-zh-en-scan.pdf" if mixed else "english-scan.pdf"
                source = root / filename
                source.write_bytes(scanned_pdf(mixed))
                identity = DoclingWorkerIdentity("isolated-zh-en", "fixture", str(index), "run", "revision")
                async with asyncio.timeout(180):
                    parsed = await registry.parse(identity, source, filename, root / f"{index}.json")
                print({"filename": filename, "text": parsed["fullText"], "capabilities": parsed["parserCapabilities"],
                       "tables": [{"rows": block["rows"], "notes": block.get("notes", [])} for block in parsed["blocks"] if block["kind"] == "table"]}, flush=True)
                assert parsed["parserCapabilities"]["ocrUsed"] is True
                tables = [block for block in parsed["blocks"] if block["kind"] == "table"]
                assert any(any("75" in row and "35" in row for row in block["rows"]) for block in tables), tables
                assert "Monitoring" in parsed["fullText"]
                assert any(any("Notes:" in note and "original" in note and "values" in note for note in block.get("notes", [])) for block in tables), tables
                if mixed:
                    assert "企业排放监测记录" in parsed["fullText"]
                    assert any(any("浓度单位" in note for note in block.get("notes", [])) for block in tables), tables
    finally:
        processes = [record.process for record in registry._pool.values()]
        await registry.shutdown()
        assert all(not process.is_alive() for process in processes)
        print({"allTestWorkersReaped": True}, flush=True)


if __name__ == "__main__":
    asyncio.run(main())
