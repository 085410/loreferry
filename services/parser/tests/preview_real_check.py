"""Offline, target-page-only preview check for existing private PDF fixtures."""
import argparse
import asyncio
import base64
import hashlib
import json
import tempfile
import time
from pathlib import Path

from app.docling_workers import DoclingWorkerIdentity, DoclingWorkerRegistry, PdfRenderWorkerRegistry


async def main(arguments):
    registry = DoclingWorkerRegistry(max_workers=1)
    render_registry = PdfRenderWorkerRegistry(max_workers=1)
    processes = []
    try:
        with tempfile.TemporaryDirectory(prefix="loreferry-preview-real-") as directory:
            root = Path(directory)
            first_source = root / "render-only.pdf"
            first_source.write_bytes(Path(arguments.source[0][0]).read_bytes())
            for index, label in enumerate(("cold-render-only", "warm-render-only")):
                started = time.monotonic()
                identity = DoclingWorkerIdentity("isolated-preview", "kb", label, "run", "rev")
                async with asyncio.timeout(180):
                    rendered = await render_registry.parse(identity, first_source, "render-only.pdf", root / f"render-{index}.json",
                                                           operation="preview", page=int(arguments.source[0][1]), locate=False)
                processes.extend(record.process for record in render_registry._pool.values())
                assert rendered["regions"] == [] and "warning" not in rendered
                assert rendered["width"] <= 1600 and rendered["width"] * rendered["height"] <= 4000000
                print(json.dumps({"operation": label, "seconds": round(time.monotonic() - started, 2),
                                  "regionCount": 0, "pngBytes": len(base64.b64decode(rendered["imageBase64"])),
                                  "workerKind": render_registry.health()["workerKind"]}, ensure_ascii=False), flush=True)
            if arguments.render_only:
                assert first_source.read_bytes() == Path(arguments.source[0][0]).read_bytes()
                return
            for index, (source_name, page) in enumerate(arguments.source):
                original = Path(source_name)
                data = original.read_bytes()
                before = hashlib.sha256(data).hexdigest()
                source = root / f"source-{index}.pdf"
                source.write_bytes(data)
                identity = DoclingWorkerIdentity("isolated-preview", "kb", str(index), "run", "rev")
                started = time.monotonic()
                async with asyncio.timeout(180):
                    result = await registry.parse(identity, source, original.name, root / f"result-{index}.json",
                                                  operation="preview", page=int(page))
                processes.extend(record.process for record in registry._pool.values())
                assert result["page"] == int(page)
                assert result["width"] <= 1600 and result["width"] * result["height"] <= 4000000
                tables = [region for region in result["regions"] if region["kind"] == "table"]
                assert tables, {"regions": len(result["regions"]), "warning": result.get("warning")}
                assert any("PM2.5" in region["text"] for region in tables), [region["text"][:100] for region in tables]
                for region in result["regions"]:
                    x, y, width, height = region["box"]
                    assert 0 <= x < 1 and 0 <= y < 1 and 0 < width <= 1 and 0 < height <= 1
                    assert x + width <= 1.000001 and y + height <= 1.000001
                assert hashlib.sha256(original.read_bytes()).hexdigest() == before
                image = base64.b64decode(result.pop("imageBase64"))
                assert image.startswith(b"\x89PNG\r\n\x1a\n")
                if arguments.output:
                    output = Path(arguments.output)
                    output.mkdir(parents=True, exist_ok=True)
                    (output / f"preview-{index}.png").write_bytes(image)
                    (output / f"preview-{index}.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
                print(json.dumps({"page": int(page), "seconds": round(time.monotonic() - started, 2),
                                  "width": result["width"], "height": result["height"], "pngBytes": len(image),
                                  "regionCount": len(result["regions"]), "tableCount": len(tables),
                                  "tableBoxes": [region["box"] for region in tables],
                                  "originalUnchanged": True}, ensure_ascii=False), flush=True)
    finally:
        await registry.shutdown()
        await render_registry.shutdown()
        assert all(not process.is_alive() for process in processes)
        print(json.dumps({"allTestWorkersReaped": True}), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", nargs=2, action="append", required=True, metavar=("PATH", "PAGE"))
    parser.add_argument("--output")
    parser.add_argument("--render-only", action="store_true", help="benchmark the lightweight lane without loading any models")
    asyncio.run(main(parser.parse_args()))
