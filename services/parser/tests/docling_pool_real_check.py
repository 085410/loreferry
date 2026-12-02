"""Explicit offline smoke check, run in an isolated parser image (no ports/DB)."""
import asyncio
import tempfile
import time
import zlib
from pathlib import Path

from app.docling_workers import DoclingWorkerIdentity, DoclingWorkerRegistry


def pdf_file(objects):
    parts = [b"%PDF-1.4\n%\xff\xff\xff\xff\n"]
    offsets = [0]
    offset = len(parts[0])
    for index, body in enumerate(objects):
        offsets.append(offset)
        entry = f"{index + 1} 0 obj\n".encode() + body + b"\nendobj\n"
        parts.append(entry)
        offset += len(entry)
    parts.append((f"xref\n0 {len(offsets)}\n0000000000 65535 f \n" + "".join(f"{value:010d} 00000 n \n" for value in offsets[1:]) +
                  f"trailer\n<< /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{offset}\n%%EOF\n").encode())
    return b"".join(parts)


def stream(body, attributes=""):
    return f"<< /Length {len(body)} {attributes} >>\nstream\n".encode() + body + b"\nendstream"


def digital_pdf():
    def text(x, y, value):
        return f"BT /F1 12 Tf {x} {y} Td ({value}) Tj ET"
    content = [text(50, 745, "LoreFerry isolated pool fixture"), text(50, 710, "Unit: mg/m3."),
               *[f"50 {y} m 510 {y} l S" for y in (650, 620, 590, 560)],
               *[f"{x} 560 m {x} 650 l S" for x in (50, 210, 360, 510)],
               text(60, 630, "Pollutant"), text(220, 630, "Daily average"), text(370, 630, "Annual average"),
               text(60, 600, "PM2.5"), text(220, 600, "75"), text(370, 600, "35"),
               text(60, 570, "SO2"), text(220, 570, "150"), text(370, 570, "60")]
    return pdf_file([b"<< /Type /Catalog /Pages 2 0 R >>", b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
                     b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
                     b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", stream("\n".join(content).encode())])


def scanned_pdf():
    from PIL import Image, ImageDraw, ImageFont
    image = Image.new("RGB", (1200, 1600), "white")
    draw = ImageDraw.Draw(image)
    font = ImageFont.load_default(size=32)
    draw.text((90, 90), "LoreFerry scan fixture", font=ImageFont.load_default(size=46), fill="black")
    for y in (260, 330, 400, 470):
        draw.line((80, y, 1120, y), fill="black", width=3)
    for x in (80, 440, 800, 1120):
        draw.line((x, 260, x, 470), fill="black", width=3)
    for row, values in enumerate((("Pollutant", "Daily average", "Annual average"), ("PM2.5", "75", "35"), ("SO2", "150", "60"))):
        for column, value in enumerate(values):
            draw.text(((100, 460, 820)[column], 275 + row * 70), value, font=font, fill="black")
    pixels = zlib.compress(image.tobytes())
    return pdf_file([b"<< /Type /Catalog /Pages 2 0 R >>", b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
                     b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>",
                     stream(pixels, "/Type /XObject /Subtype /Image /Width 1200 /Height 1600 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode"),
                     stream(b"q 600 0 0 800 0 0 cm /Im0 Do Q")])


async def main():
    registry = DoclingWorkerRegistry(max_workers=2)
    pids = []
    try:
        with tempfile.TemporaryDirectory(prefix="loreferry-pool-real-") as directory:
            root = Path(directory)
            for index, (name, data, expect_ocr) in enumerate((
                ("digital.pdf", digital_pdf(), False), ("scan.pdf", scanned_pdf(), True),
                ("digital-again.pdf", digital_pdf(), False),
            )):
                source = root / name
                source.write_bytes(data)
                identity = DoclingWorkerIdentity("isolated-fixture", "kb", str(index), "run", "rev")
                start = time.monotonic()
                async with asyncio.timeout(180):
                    parsed = await registry.parse(identity, source, name, root / f"{index}.json")
                pids.append(next(iter(registry._pool.values())).process.pid)
                assert parsed["parserCapabilities"]["ocrUsed"] is expect_ocr, parsed["parserCapabilities"]
                tables = [block for block in parsed["blocks"] if block["kind"] == "table"]
                assert any(any("75" in row and "35" in row for row in table.get("rows", [])) for table in tables), tables
                print({"filename": name, "seconds": round(time.monotonic() - start, 2), "pid": pids[-1],
                       "capabilities": parsed["parserCapabilities"], "tables": len(tables)}, flush=True)
            assert len(set(pids)) == 1, pids
            async def parallel_parse(index):
                name = f"parallel-{index}.pdf"
                source = root / name
                source.write_bytes(digital_pdf())
                ident = DoclingWorkerIdentity("isolated-fixture", "kb", name, "run", "rev")
                async with asyncio.timeout(180):
                    result = await registry.parse(ident, source, name, root / f"parallel-{index}.json")
                assert result["title"] == name
                assert result["parserCapabilities"]["ocrUsed"] is False
                return name
            start = time.monotonic()
            await asyncio.gather(parallel_parse(1), parallel_parse(2))
            assert len(registry._pool) == 2, registry.health()
            print({"reuseVerified": True, "parallelIsolationVerified": True,
                   "parallelSeconds": round(time.monotonic() - start, 2), "pool": registry.health()}, flush=True)
    finally:
        processes = [record.process for record in registry._pool.values()]
        await registry.shutdown()
        assert all(not process.is_alive() for process in processes)
        print({"allTestWorkersReaped": True}, flush=True)


if __name__ == "__main__":
    asyncio.run(main())
