"""Real model-free worker checks, isolated subprocesses and source-generated PDFs."""
import asyncio
import base64
import importlib.abc
import importlib.util
import sys
import tempfile
import unittest
from pathlib import Path

from app.docling_workers import (
    DoclingWorkerError, DoclingWorkerRegistry, PdfRenderWorkerRegistry, _run_pdf_render_worker,
)
from tests.docling_pool_real_check import digital_pdf
from tests.test_docling_workers import fake_worker, identity


FORBIDDEN = {"torch", "docling", "docling_core", "transformers", "rapidocr", "onnxruntime", "pypdf"}


class RejectModelImports(importlib.abc.MetaPathFinder):
    def find_spec(self, fullname, path=None, target=None):
        if fullname.split(".", 1)[0] in FORBIDDEN or fullname == "app.parsers":
            raise AssertionError(f"cold render must not import {fullname}")
        return None


def guarded_render_worker(connection, cancel_event):
    # Raising on an attempted import also catches imports hidden in a failed
    # fallback. These modules must be absent before and after a successful job.
    assert not any(name.split(".", 1)[0] in FORBIDDEN or name == "app.parsers" for name in sys.modules)
    sys.meta_path.insert(0, RejectModelImports())
    _run_pdf_render_worker(connection, cancel_event)


HAS_PDF = bool(importlib.util.find_spec("pypdfium2") and importlib.util.find_spec("PIL"))


class RenderBudgetTests(unittest.IsolatedAsyncioTestCase):
    async def test_render_lane_is_small_and_rejects_ocr_before_starting_processes(self):
        registry = PdfRenderWorkerRegistry(max_workers=100)
        try:
            health = registry.health()
            self.assertEqual(health["configuredConcurrency"], 4)
            self.assertEqual(health["workerKind"], "pdf-render")
            self.assertLess(health["estimatedWorkerBytes"], 512 * 1024 ** 2)
            for kwargs in ({}, {"operation": "preview", "page": 1, "locate": True}):
                with self.assertRaises(DoclingWorkerError):
                    await registry.parse(identity("invalid"), Path("source.pdf"), "source.pdf", Path("result.json"), **kwargs)
            self.assertEqual(registry.health()["processes"], 0)
        finally:
            await registry.shutdown()

    async def test_render_wait_queue_is_bounded_cancellable_and_respects_memory_reserve(self):
        registry = PdfRenderWorkerRegistry(max_queue=1, memory_probe=lambda: {
            "availableBytes": 128 * 1024 ** 2, "pressureAvg10": 0, "cpuPressureAvg10": 0})
        task = asyncio.create_task(registry.parse(identity("waiting"), Path("source.pdf"), "source.pdf",
                                                 Path("result.json"), operation="preview", page=1, locate=False))
        try:
            async with asyncio.timeout(5):
                while registry.queued_count() != 1:
                    await asyncio.sleep(0.01)
            self.assertEqual(registry.health()["processes"], 0)
            with self.assertRaises(DoclingWorkerError) as error:
                await registry.parse(identity("overflow"), Path("source.pdf"), "source.pdf", Path("result.json"),
                                     operation="preview", page=1, locate=False)
            self.assertEqual(error.exception.code, "DOCLING_PARSE_QUEUE_FULL")
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
            self.assertEqual(registry.queued_count(), 0)
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            await registry.shutdown()

    async def test_sustained_cpu_pressure_retries_interactive_render_after_short_cooldown(self):
        now = [1000.0]
        registry = PdfRenderWorkerRegistry(worker_target=fake_worker, clock=lambda: now[0], memory_probe=lambda: {
            "availableBytes": 8 * 1024 ** 3, "pressureAvg10": 0, "cpuPressureAvg10": 90})
        task = None
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            try:
                registry._update_target(registry._resources())
                now[0] += registry._cpu_hold_seconds + 1
                registry._update_target(registry._resources())
                self.assertLessEqual(registry._cooldown, 10)
                task = asyncio.create_task(registry.parse(identity("probe"), root / "source.pdf", "source.pdf",
                                                          root / "result.json", operation="preview", page=1, locate=False))
                async with asyncio.timeout(5):
                    while registry.queued_count() != 1:
                        await asyncio.sleep(0.01)
                self.assertEqual(registry.active_count(), 0)
                now[0] += registry._cooldown + 1
                result = await asyncio.wait_for(task, 5)
                self.assertFalse(result["locate"])
            finally:
                if task is not None:
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
                await registry.shutdown()


@unittest.skipUnless(HAS_PDF, "requires the existing parser dependency image")
class ModelFreeRenderTests(unittest.IsolatedAsyncioTestCase):
    async def test_cancelling_a_cold_render_reaps_its_process_and_removes_private_result(self):
        registry = PdfRenderWorkerRegistry(worker_target=guarded_render_worker, memory_probe=lambda: {
            "availableBytes": 8 * 1024 ** 3, "pressureAvg10": 0, "cpuPressureAvg10": 0},
            cooperative_grace_seconds=0.01, terminate_grace_seconds=0.1)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "source.pdf"
            source.write_bytes(digital_pdf())
            task = asyncio.create_task(registry.parse(identity("cancelled"), source, "source.pdf", root / "result.json",
                                                      operation="preview", page=1, locate=False))
            try:
                async with asyncio.timeout(5):
                    while registry.active_count() != 1:
                        await asyncio.sleep(0.001)
                process = next(iter(registry._pool.values())).process
                task.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await task
                self.assertFalse(process.is_alive())
                self.assertEqual(registry.active_count(), 0)
                self.assertEqual(list(root.glob("*.json")), [])
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
                await registry.shutdown()

    async def test_cold_and_warm_renders_finish_while_ocr_is_busy_without_importing_models_or_pypdf(self):
        resource = lambda: {"availableBytes": 8 * 1024 ** 3, "pressureAvg10": 0, "cpuPressureAvg10": 0}
        render = PdfRenderWorkerRegistry(max_workers=1, worker_target=guarded_render_worker, memory_probe=resource)
        ocr = DoclingWorkerRegistry(max_workers=1, worker_target=fake_worker, memory_probe=resource,
                                    cooperative_grace_seconds=0.01, terminate_grace_seconds=0.1)
        processes = []
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "source.pdf"
            original = digital_pdf()
            source.write_bytes(original)
            slow = asyncio.create_task(ocr.parse(identity("slow"), source, "slow.pdf", root / "slow.json"))
            try:
                async with asyncio.timeout(5):
                    while not any(not item.starting for item in ocr._pool.values()):
                        await asyncio.sleep(0.01)
                for index in range(2):
                    async with asyncio.timeout(5):
                        result = await render.parse(identity(f"render-{index}"), source, "source.pdf",
                                                    root / f"render-{index}.json", operation="preview", page=1, locate=False)
                    self.assertTrue(base64.b64decode(result["imageBase64"]).startswith(b"\x89PNG\r\n\x1a\n"))
                    self.assertEqual(result["regions"], [])
                    self.assertFalse(slow.done(), "render must not wait for OCR completion")
                    self.assertEqual(source.read_bytes(), original)
                self.assertEqual(len(render._pool), 1, "warm render reuses its model-free worker")
                self.assertEqual(list(root.glob("*.json")), [])
            finally:
                processes.extend(item.process for registry in (render, ocr) for item in registry._pool.values())
                slow.cancel()
                await asyncio.gather(slow, return_exceptions=True)
                await render.shutdown()
                await ocr.shutdown()
                self.assertTrue(all(not process.is_alive() for process in processes))


if __name__ == "__main__":
    unittest.main()
