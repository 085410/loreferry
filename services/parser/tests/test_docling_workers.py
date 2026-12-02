"""Stdlib-only tests: no network, model initialization, service or database."""
import asyncio
import json
import importlib.util
import os
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from app.docling_workers import (
    DoclingWorkerCancelledError, DoclingWorkerError, DoclingWorkerIdentity,
    DoclingWorkerRegistry, _write_worker_result, memory_snapshot,
)


def fake_worker(connection, cancel_event):
    connection.send({"type": "ready"})
    while not cancel_event.is_set():
        command = connection.recv()
        if command is None:
            break
        if command["filename"].startswith("slow"):
            time.sleep(10)
        if command["filename"] == "finish.pdf":
            time.sleep(0.3)
        if command["filename"] == "crash.pdf":
            os._exit(3)
        if command["filename"] == "failure.pdf":
            connection.send({"type": "failed", "taskId": command["taskId"],
                             "code": "DOCLING_PARSE_FAILED", "stage": "parse", "errorType": "BadPdf"})
            break
        _write_worker_result(command["resultPath"], {"ok": True, "document": {
            "filename": command["filename"], "pid": os.getpid(), "taskId": command["taskId"],
            "operation": command.get("operation", "parse"), "page": command.get("page"),
            "locate": command.get("locate"),
        }})
        connection.send({"type": "done", "taskId": command["taskId"], "ok": True})
    connection.close()


def identity(value):
    return DoclingWorkerIdentity("account", "kb", value, "run", "rev")


class WorkerTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name)
        self.available = 12 * 1024 ** 3
        self.now = 1000.0
        self.cpu_pressure = 0.0
        self.registry = DoclingWorkerRegistry(
            max_workers=2, max_queue=3, worker_target=fake_worker,
            memory_probe=lambda: {"availableBytes": self.available, "pressureAvg10": 0, "limitBytes": None, "cpuPressureAvg10": self.cpu_pressure},
            clock=lambda: self.now, cooperative_grace_seconds=0.01, terminate_grace_seconds=0.1,
        )

    async def asyncTearDown(self):
        processes = [record.process for record in self.registry._pool.values()]
        await self.registry.shutdown()
        self.assertTrue(all(not process.is_alive() for process in processes))
        self.directory.cleanup()

    async def parse(self, value, filename=None):
        return await self.registry.parse(identity(value), self.root / "source.pdf", filename or f"{value}.pdf", self.root / f"{value}.json")

    async def until(self, predicate):
        async with asyncio.timeout(5):
            while not predicate():
                await asyncio.sleep(0.01)

    async def test_reuses_process_but_not_document_identity_or_result(self):
        first = await self.parse("first")
        second = await self.parse("second")
        self.assertEqual(first["pid"], second["pid"])
        self.assertNotEqual(first["taskId"], second["taskId"])
        self.assertEqual(second["filename"], "second.pdf")
        self.assertEqual(list(self.root.glob("*.json")), [])
        self.assertEqual(self.registry.active_count(), 0)
        self.assertEqual(self.registry.health()["idle"], 1)

    async def test_preview_uses_same_pool_and_keeps_its_operation_and_requested_page(self):
        parsed = await self.parse("parse-before")
        preview = await self.registry.parse(identity("preview"), self.root / "source.pdf", "preview.pdf",
                                            self.root / "preview.json", operation="preview", page=6, locate=False)
        parsed_after = await self.parse("parse-after")
        self.assertEqual(preview["operation"], "preview")
        self.assertEqual(preview["page"], 6)
        self.assertFalse(preview["locate"])
        self.assertEqual(parsed["pid"], preview["pid"])
        self.assertEqual(preview["pid"], parsed_after["pid"])
        self.assertEqual(parsed_after["operation"], "parse")
        self.assertIsNone(parsed_after["page"])
        self.assertEqual(list(self.root.glob("*.json")), [])

    async def test_invalid_preview_operation_does_not_start_or_queue_a_process(self):
        for operation, page in (("unexpected", None), ("preview", 0), ("preview", True), ("preview", None)):
            with self.assertRaises(DoclingWorkerError):
                await self.registry.parse(identity(str(page)), self.root / "source.pdf", "bad.pdf",
                                          self.root / "bad.json", operation=operation, page=page)
        self.assertEqual(len(self.registry._pool), 0)
        self.assertEqual(self.registry.queued_count(), 0)

    async def test_cancelling_one_active_worker_preserves_other_worker(self):
        slow = asyncio.create_task(self.parse("slow", "slow.pdf"))
        await self.until(lambda: any(not record.starting for record in self.registry._pool.values()))
        other = await self.parse("other")
        cancelled = await self.registry.cancel(identity("slow"))
        self.assertTrue(cancelled["reaped"])
        with self.assertRaises(DoclingWorkerCancelledError):
            await slow
        next_result = await self.parse("next")
        self.assertEqual(other["pid"], next_result["pid"])

    async def test_cancelled_async_task_reaps_assigned_process(self):
        task = asyncio.create_task(self.parse("slow", "slow.pdf"))
        await self.until(lambda: self.registry.active_count() == 1)
        process = next(iter(self.registry._pool.values())).process
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertFalse(process.is_alive())
        self.assertEqual(self.registry.active_count(), 0)
        await self.parse("replacement")

    async def test_low_memory_queues_without_starting_models_and_recovers(self):
        self.available = 512 * 1024 ** 2
        task = asyncio.create_task(self.parse("waiting"))
        await self.until(lambda: self.registry.queued_count() == 1)
        self.assertEqual(len(self.registry._pool), 0)
        self.assertEqual(self.registry.health()["admissionReason"], "memory_pressure")
        self.available = 12 * 1024 ** 3
        self.now += 200
        result = await asyncio.wait_for(task, 5)
        self.assertEqual(result["filename"], "waiting.pdf")

    async def test_recycled_high_rss_worker_does_not_permanently_block_single_worker_budget(self):
        # 147: 4 GiB cgroup, 512 MiB reserve, 2.87 GiB currently available.
        # The previous worker's RSS*1.25 exceeded this even AFTER it was reaped.
        self.registry._reserve = 512 * 1024 ** 2
        self.registry._max_rss = 2560 * 1024 ** 2
        self.available = int(2.87 * 1024 ** 3)
        with patch("app.docling_workers._rss_bytes", return_value=int(2.6 * 1024 ** 3)):
            first = await asyncio.wait_for(self.parse("first-high-rss"), 5)
            self.assertEqual(self.registry.health()["processes"], 0)
            self.assertGreater(self.registry.health()["estimatedWorkerBytes"], self.available)
            self.assertTrue(self.registry.health()["acceptingParses"])
            second = await asyncio.wait_for(self.parse("replacement-high-rss"), 5)
        self.assertNotEqual(first["pid"], second["pid"])
        self.assertEqual(self.registry.health()["processes"], 0)

    async def test_health_reports_unadmittable_cold_start_before_any_request(self):
        self.available = self.registry._reserve + self.registry._cold_estimate - 1
        self.assertFalse(self.registry.health()["acceptingParses"])
        self.assertEqual(self.registry.health()["admissionReason"], "worker_memory_budget")
        self.assertEqual(self.registry.queued_count(), 0)

    async def test_resource_blocked_queue_fails_bounded_without_spawning_or_leaking_identity(self):
        self.available = self.registry._reserve + self.registry._cold_estimate - 1
        task = asyncio.create_task(self.parse("budget-blocked"))
        await self.until(lambda: self.registry.queued_count() == 1)
        self.now += self.registry._admission_timeout + 1
        with self.assertRaises(DoclingWorkerError) as raised:
            await asyncio.wait_for(task, 5)
        self.assertEqual(raised.exception.code, "DOCLING_RESOURCE_PRESSURE")
        self.assertEqual(len(self.registry._pool), 0)
        self.assertEqual(self.registry.queued_count(), 0)
        self.available = 12 * 1024 ** 3
        await self.parse("budget-blocked")

    async def test_additional_worker_still_requires_observed_peak_and_resource_failures_back_off(self):
        self.registry._reserve = 512 * 1024 ** 2
        self.registry._estimate = int(3.25 * 1024 ** 3)
        self.available = int(2.87 * 1024 ** 3)
        slow = asyncio.create_task(self.parse("slow-budget", "slow.pdf"))
        await self.until(lambda: any(not record.starting for record in self.registry._pool.values()))
        second = asyncio.create_task(self.parse("second-budget"))
        await self.until(lambda: self.registry.queued_count() == 1)
        self.assertEqual(len(self.registry._pool), 1)
        self.now += self.registry._admission_timeout + 1
        with self.assertRaises(DoclingWorkerError) as raised:
            await asyncio.wait_for(second, 5)
        self.assertEqual(raised.exception.code, "DOCLING_RESOURCE_PRESSURE")
        slow.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await slow
        self.registry.note_resource_failure()
        self.assertEqual(self.registry.health()["admissionReason"], "worker_failure_cooldown")
        retry = asyncio.create_task(self.parse("post-failure"))
        await self.until(lambda: self.registry.queued_count() == 1)
        self.assertEqual(len(self.registry._pool), 0)
        self.now += self.registry._cooldown + 1
        await asyncio.wait_for(retry, 5)

    async def test_sustained_cpu_pressure_lowers_target_and_pauses_new_dispatch_until_recovery(self):
        self.cpu_pressure = 90.0
        self.registry._update_target(self.registry._resources())
        # A short spike must not change concurrency.
        self.assertEqual(self.registry.health()["targetConcurrency"], 2)
        self.now += self.registry._cpu_hold_seconds + 1
        self.registry._update_target(self.registry._resources())
        self.assertEqual(self.registry.health()["targetConcurrency"], 1)
        self.assertEqual(self.registry.health()["admissionReason"], "cpu_pressure")
        task = asyncio.create_task(self.parse("cpu-wait"))
        await self.until(lambda: self.registry.queued_count() == 1)
        self.assertEqual(len(self.registry._pool), 0)
        self.cpu_pressure = 0.0
        self.now += self.registry._cooldown + 1
        result = await asyncio.wait_for(task, 5)
        self.assertEqual(result["filename"], "cpu-wait.pdf")
        self.assertEqual(self.registry.health()["targetConcurrency"], 2)

    async def test_cpu_pressure_does_not_cancel_running_document(self):
        active = asyncio.create_task(self.parse("finishing", "finish.pdf"))
        await self.until(lambda: self.registry.active_count() == 1)
        self.cpu_pressure = 90.0
        self.registry._update_target(self.registry._resources())
        self.now += self.registry._cpu_hold_seconds + 1
        self.registry._update_target(self.registry._resources())
        waiting = asyncio.create_task(self.parse("after-pressure"))
        await self.until(lambda: self.registry.queued_count() == 1)
        result = await asyncio.wait_for(active, 5)
        self.assertEqual(result["filename"], "finish.pdf")
        self.assertEqual(self.registry.queued_count(), 1)
        self.cpu_pressure = 0.0
        self.now += self.registry._cooldown + 1
        await asyncio.wait_for(waiting, 5)

    async def test_permanent_cpu_pressure_allows_a_single_cooldown_probe(self):
        self.cpu_pressure = 90.0
        self.registry._update_target(self.registry._resources())
        self.now += self.registry._cpu_hold_seconds + 1
        self.registry._update_target(self.registry._resources())
        task = asyncio.create_task(self.parse("cpu-probe"))
        await self.until(lambda: self.registry.queued_count() == 1)
        self.assertEqual(self.registry.active_count(), 0)
        self.now += self.registry._cooldown + 1
        result = await asyncio.wait_for(task, 5)
        self.assertEqual(result["filename"], "cpu-probe.pdf")
        self.assertEqual(self.registry.health()["targetConcurrency"], 1)

    async def test_missing_cpu_psi_does_not_block_existing_memory_admission(self):
        self.cpu_pressure = None
        result = await self.parse("without-psi")
        self.assertEqual(result["filename"], "without-psi.pdf")
        self.assertEqual(self.registry.health()["targetConcurrency"], 2)

    async def test_queue_is_bounded_and_cancellable_under_memory_pressure(self):
        self.available = 512 * 1024 ** 2
        tasks = [asyncio.create_task(self.parse(str(index))) for index in range(3)]
        await self.until(lambda: self.registry.queued_count() == 3)
        with self.assertRaises(DoclingWorkerError) as error:
            await self.parse("overflow")
        self.assertEqual(error.exception.code, "DOCLING_PARSE_QUEUE_FULL")
        await self.registry.cancel(identity("1"))
        with self.assertRaises(DoclingWorkerCancelledError):
            await tasks[1]
        self.assertEqual(self.registry.queued_count(), 2)
        for task in (tasks[0], tasks[2]):
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    async def test_duplicate_identity_is_rejected_without_touching_original(self):
        task = asyncio.create_task(self.parse("slow", "slow.pdf"))
        await self.until(lambda: self.registry.active_count() == 1)
        with self.assertRaises(DoclingWorkerError) as error:
            await self.parse("slow")
        self.assertEqual(error.exception.code, "DOCLING_WORKER_ALREADY_RUNNING")
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)

    async def test_crash_retires_worker_and_reduces_concurrency_until_cooldown(self):
        with self.assertRaises(DoclingWorkerError):
            await self.parse("crash", "crash.pdf")
        self.assertEqual(self.registry.health()["processes"], 0)
        self.assertEqual(self.registry.health()["targetConcurrency"], 1)
        replacement = asyncio.create_task(self.parse("replacement"))
        await self.until(lambda: self.registry.queued_count() == 1)
        self.assertEqual(self.registry.health()["processes"], 0)
        self.assertEqual(self.registry.health()["targetConcurrency"], 1)
        self.now += 200
        await asyncio.wait_for(replacement, 5)
        self.assertEqual(self.registry.health()["targetConcurrency"], 2)

    async def test_document_failure_never_reuses_contaminated_worker(self):
        first = await self.parse("first")
        with self.assertRaises(DoclingWorkerError):
            await self.parse("failure", "failure.pdf")
        second = await self.parse("second")
        self.assertNotEqual(first["pid"], second["pid"])

    async def test_periodic_recycling(self):
        self.registry._max_documents = 2
        first = await self.parse("first")
        second = await self.parse("second")
        third = await self.parse("third")
        self.assertEqual(first["pid"], second["pid"])
        self.assertNotEqual(second["pid"], third["pid"])

    async def test_idle_retirement_reserves_worker_before_stop_thread_runs(self):
        first = await self.parse("before-retirement")
        record = next(iter(self.registry._pool.values()))
        entered = threading.Event()
        release = threading.Event()
        original_stop = self.registry._stop
        def gated_stop(target):
            if target is record:
                entered.set()
                release.wait(5)
            return original_stop(target)
        retirement = task = None
        with patch.object(self.registry, "_stop", side_effect=gated_stop):
            try:
                retirement = asyncio.create_task(self.registry._retire(record))
                await self.until(entered.is_set)
                # _stop has not set stopped yet. This admission must reserve a
                # different process instead of reusing the one being retired.
                self.assertFalse(record.stopped)
                task = asyncio.create_task(self.parse("during-retirement", "finish.pdf"))
                await self.until(lambda: self.registry.active_count() == 1)
                self.assertIsNone(record.identity)
                self.assertTrue(record.retiring)
                release.set()
                await retirement
                result = await asyncio.wait_for(task, 5)
                self.assertNotEqual(result["pid"], first["pid"])
            finally:
                release.set()
                if retirement:
                    await asyncio.gather(retirement, return_exceptions=True)
                if task:
                    await asyncio.gather(task, return_exceptions=True)

    async def test_idle_workers_are_reaped_without_stopping_registry(self):
        await self.parse("idle")
        process = next(iter(self.registry._pool.values())).process
        self.now += self.registry._idle_seconds + 1
        await self.until(lambda: len(self.registry._pool) == 0)
        self.assertFalse(process.is_alive())
        result = await self.parse("after-idle")
        self.assertNotEqual(result["pid"], process.pid)

    async def test_shutdown_cancels_queued_work_and_reaps_active_work(self):
        self.registry._max_workers = self.registry._target = 1
        active = asyncio.create_task(self.parse("slow", "slow.pdf"))
        await self.until(lambda: self.registry.active_count() == 1)
        queued = asyncio.create_task(self.parse("queued"))
        await self.until(lambda: self.registry.queued_count() == 1)
        process = next(iter(self.registry._pool.values())).process
        await self.registry.shutdown()
        results = await asyncio.gather(active, queued, return_exceptions=True)
        self.assertTrue(all(isinstance(result, DoclingWorkerCancelledError) for result in results))
        self.assertFalse(process.is_alive())
        self.assertEqual(self.registry.queued_count(), 0)

    def test_memory_probe_reports_sane_values(self):
        snapshot = memory_snapshot()
        self.assertGreaterEqual(snapshot["pressureAvg10"], 0)
        self.assertTrue(snapshot["cpuPressureAvg10"] is None or snapshot["cpuPressureAvg10"] >= 0)
        self.assertTrue(snapshot["availableBytes"] is None or snapshot["availableBytes"] >= 0)


@unittest.skipUnless(importlib.util.find_spec("docling"), "requires the existing parser dependency image")
class ConverterThreadBudgetTests(unittest.TestCase):
    def test_docling_and_installed_rapidocr_session_share_explicit_thread_budget(self):
        from app.parsers import _build_docling_converter
        from docling.datamodel.base_models import InputFormat
        from rapidocr.inference_engine.onnxruntime.main import OrtInferSession
        from omegaconf import OmegaConf
        # RapidOCR ignores values larger than os.cpu_count(). Keep this API
        # compatibility test portable while deployment's configured budget is
        # independent of parsing concurrency and hardware core count.
        budget = max(1, min(2, os.cpu_count() or 1))
        with patch.dict(os.environ, {"RAG_PDF_WORKER_THREADS": str(budget)}), \
                patch("docling.document_converter.DocumentConverter") as factory:
            _build_docling_converter(Path("/offline-artifacts-not-loaded"))
            options = factory.call_args.kwargs["format_options"][InputFormat.PDF].pipeline_options
            self.assertEqual(options.accelerator_options.num_threads, budget)
            params = options.ocr_options.rapidocr_params
            self.assertEqual(params["EngineConfig.onnxruntime.intra_op_num_threads"], budget)
            self.assertEqual(params["EngineConfig.onnxruntime.inter_op_num_threads"], budget)
            config = OmegaConf.create({"enable_cpu_mem_arena": True,
                "intra_op_num_threads": params["EngineConfig.onnxruntime.intra_op_num_threads"],
                "inter_op_num_threads": params["EngineConfig.onnxruntime.inter_op_num_threads"]})
            session = OrtInferSession._init_sess_opts(config)
            self.assertEqual(session.intra_op_num_threads, budget)
            self.assertEqual(session.inter_op_num_threads, budget)
            factory.return_value.initialize_pipeline.assert_called_once_with(InputFormat.PDF)


class ConverterIsolationTests(unittest.TestCase):
    def test_converter_initialized_once_and_page_sources_cleared_on_success_and_failure(self):
        from app import parsers
        class Converter:
            _loreferry_page_sources = {99: (True, True)}
        converter = Converter()
        seen = []
        def convert(current, path, filename):
            self.assertIs(current, converter)
            self.assertEqual(current._loreferry_page_sources, {})
            current._loreferry_page_sources[1] = (True, False)
            seen.append(filename)
            if filename == "fail.pdf":
                raise ValueError("synthetic conversion failure")
            return {"filename": filename}
        with patch.object(parsers, "_reusable_converter", None), \
                patch.object(parsers, "require_docling_models_ready"), \
                patch.object(parsers, "_build_docling_converter", return_value=converter) as build, \
                patch.object(parsers, "_convert_pdf_with_docling", side_effect=convert):
            parsers.parse_pdf_with_docling("a", "a.pdf")
            parsers.parse_pdf_with_docling("b", "b.pdf")
            with self.assertRaises(ValueError):
                parsers.parse_pdf_with_docling("fail", "fail.pdf")
            self.assertEqual(build.call_count, 1)
            self.assertEqual(converter._loreferry_page_sources, {})
            self.assertEqual(seen, ["a.pdf", "b.pdf", "fail.pdf"])


if __name__ == "__main__":
    unittest.main()
