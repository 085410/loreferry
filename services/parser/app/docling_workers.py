# Adapted independently from RateChat Plus / LibreChat; see LICENSE.upstream.
"""Bounded, reusable Docling processes with cancellable per-document ownership.

Only filenames and completion messages cross the pipe. Document results remain in
per-request private files, and a cancelled/failed worker is never reused.
"""
import asyncio
import json
import multiprocessing
import os
import threading
import time
import uuid
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Optional


class DoclingWorkerCancelledError(Exception):
    code = "DOCLING_PARSE_CANCELLED"


class DoclingWorkerError(Exception):
    def __init__(self, code: str, stage: str, error_type: str):
        super().__init__(code)
        self.code = code
        self.stage = stage
        self.error_type = error_type


@dataclass(frozen=True)
class DoclingWorkerIdentity:
    tenant_id: str
    knowledge_base_id: str
    document_id: str
    run_id: str
    revision: str

    @property
    def key(self) -> str:
        return ":".join((self.tenant_id, self.knowledge_base_id, self.document_id, self.run_id, self.revision))


@dataclass
class _WorkerRecord:
    worker_id: str
    process: multiprocessing.Process
    connection: object
    cancel_event: object
    identity: Optional[DoclingWorkerIdentity] = None
    starting: bool = True
    documents: int = 0
    stopped: bool = False
    retiring: bool = False
    last_used: float = 0.0
    stop_lock: threading.Lock = field(default_factory=threading.Lock)


@dataclass
class _QueuedParse:
    identity: DoclingWorkerIdentity
    ready: asyncio.Future
    cancelled: bool = False
    blocked_since: Optional[float] = None


def _write_worker_result(result_path: str, payload: dict) -> None:
    target = Path(result_path)
    temporary = target.with_suffix(f".{uuid.uuid4().hex}.tmp")
    temporary.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    os.replace(temporary, target)


def _worker_command_loop(connection, cancel_event, *, render_only=False) -> None:
    from app.preview import preview_pdf_page
    connection.send({"type": "ready"})
    while not cancel_event.is_set():
        command = connection.recv()
        if command is None:
            break
        task_id = command["taskId"]
        try:
            operation = command.get("operation", "parse")
            if render_only and (operation != "preview" or command.get("locate", True) is not False):
                raise DoclingWorkerError("PDF_PREVIEW_INVALID_REQUEST", "preview", "InvalidInput")
            if operation == "preview":
                parsed = preview_pdf_page(command["sourcePath"], command["filename"], command["page"],
                                          locate=command.get("locate", True))
            else:
                from app.parsers import parse_pdf_with_docling
                parsed = parse_pdf_with_docling(command["sourcePath"], command["filename"])
            if cancel_event.is_set():
                break
            _write_worker_result(command["resultPath"], {"ok": True, "document": parsed})
            connection.send({"type": "done", "taskId": task_id, "ok": True})
        except BaseException as error:
            if not cancel_event.is_set():
                connection.send({"type": "failed", "taskId": task_id,
                                 "code": getattr(error, "code", "DOCLING_PARSE_FAILED"),
                                 "stage": getattr(error, "stage", "parse"),
                                 "errorType": type(error).__name__})
            # A failed conversion may leave model/backend state behind.
            break


def _run_docling_worker(connection, cancel_event) -> None:
    # Applied before importing Torch/ONNX; every process has its own budget.
    threads = str(max(1, int(os.getenv("RAG_PDF_WORKER_THREADS", "2"))))
    os.environ["DOCLING_NUM_THREADS"] = threads
    os.environ["OMP_NUM_THREADS"] = threads
    os.environ["MKL_NUM_THREADS"] = threads
    os.environ["OPENBLAS_NUM_THREADS"] = threads
    try:
        from app.parsers import get_reusable_docling_converter
        get_reusable_docling_converter()
        _worker_command_loop(connection, cancel_event)
    except (EOFError, BrokenPipeError):
        pass
    except BaseException as error:
        try:
            connection.send({"type": "failed", "code": getattr(error, "code", "DOCLING_MODEL_INIT_FAILED"),
                             "stage": getattr(error, "stage", "model_init"), "errorType": type(error).__name__})
        except (EOFError, BrokenPipeError, OSError):
            pass
    finally:
        connection.close()


def _run_pdf_render_worker(connection, cancel_event) -> None:
    """PDFium/Pillow only: a cold original-page render never imports an ML stack."""
    threads = str(max(1, int(os.getenv("RAG_PDF_RENDER_WORKER_THREADS", "1"))))
    for variable in ("OMP_NUM_THREADS", "MKL_NUM_THREADS", "OPENBLAS_NUM_THREADS"):
        os.environ[variable] = threads
    try:
        _worker_command_loop(connection, cancel_event, render_only=True)
    except (EOFError, BrokenPipeError):
        pass
    except BaseException as error:
        try:
            connection.send({"type": "failed", "code": "PDF_PREVIEW_FAILED", "stage": "preview",
                             "errorType": type(error).__name__})
        except (EOFError, BrokenPipeError, OSError):
            pass
    finally:
        connection.close()


def _read_number(path: Path) -> Optional[int]:
    try:
        value = path.read_text().strip()
        return None if value == "max" else int(value)
    except (OSError, ValueError):
        return None


def _pressure_average(path: Path) -> Optional[float]:
    try:
        for line in path.read_text().splitlines():
            if line.startswith("some "):
                return float(dict(item.split("=", 1) for item in line.split()[1:])["avg10"])
    except (OSError, KeyError, ValueError):
        pass
    return None


def memory_snapshot() -> dict:
    """Use host availability and the tightest visible cgroup limit, no psutil."""
    available = None
    try:
        values = dict(line.split(":", 1) for line in Path("/proc/meminfo").read_text().splitlines())
        available = int(values["MemAvailable"].split()[0]) * 1024
    except (OSError, KeyError, ValueError):
        pass
    limits = []
    roots = [Path("/sys/fs/cgroup")]
    # On a non-namespaced host the process may be below the root cgroup.
    try:
        for line in Path("/proc/self/cgroup").read_text().splitlines():
            hierarchy, controllers, relative = line.split(":", 2)
            if hierarchy == "0" and not controllers:
                nested = (Path("/sys/fs/cgroup") / relative.lstrip("/")).resolve()
                if nested.is_relative_to(roots[0]):
                    roots.extend([nested, *nested.parents])
    except (OSError, ValueError):
        pass
    for root in roots:
        if not root.is_relative_to(Path("/sys/fs/cgroup")):
            continue
        limit = _read_number(root / "memory.max")
        current = _read_number(root / "memory.current")
        # cgroup v1 fallback (Docker can still use this hierarchy).
        if limit is None:
            limit = _read_number(root / "memory" / "memory.limit_in_bytes")
            current = _read_number(root / "memory" / "memory.usage_in_bytes")
        if limit is not None and current is not None and limit < 1 << 60:
            limits.append(limit)
            remaining = max(0, limit - current)
            available = remaining if available is None else min(available, remaining)
    # Prefer this service's cgroup PSI over unrelated host workloads when it
    # exists. Older kernels without PSI retain memory/failure admission only.
    cgroups = sorted({root for root in roots if root.is_relative_to(Path("/sys/fs/cgroup"))},
                     key=lambda root: len(root.parts), reverse=True)
    def pressure(kind):
        for target in [*(root / f"{kind}.pressure" for root in cgroups), Path(f"/proc/pressure/{kind}")]:
            value = _pressure_average(target)
            if value is not None:
                return value
        return None
    return {"availableBytes": available, "limitBytes": min(limits) if limits else None,
            "pressureAvg10": pressure("memory") or 0.0, "cpuPressureAvg10": pressure("cpu")}



def _rss_bytes(pid: Optional[int]) -> int:
    if not pid:
        return 0
    try:
        for line in Path(f"/proc/{pid}/status").read_text().splitlines():
            if line.startswith("VmRSS:"):
                return int(line.split()[1]) * 1024
    except (OSError, ValueError):
        pass
    return 0


class DoclingWorkerRegistry:
    def __init__(self, *, context=None, cooperative_grace_seconds: float = 0.25,
                 terminate_grace_seconds: float = 1.0,
                 process_factory: Optional[Callable] = None, worker_target: Optional[Callable] = None,
                 max_workers: Optional[int] = None, max_queue: Optional[int] = None,
                 memory_probe: Callable = memory_snapshot, clock: Callable = time.monotonic,
                 worker_kind: str = "docling"):
        if worker_kind not in ("docling", "pdf-render"):
            raise ValueError("unknown PDF worker kind")
        render_only = worker_kind == "pdf-render"
        prefix = "RAG_PDF_RENDER" if render_only else "RAG_PDF"
        self._render_only = render_only
        self._worker_name = worker_kind
        self._context = context or multiprocessing.get_context("spawn")
        self._cooperative_grace_seconds = cooperative_grace_seconds
        self._terminate_grace_seconds = terminate_grace_seconds
        self._process_factory = process_factory or self._context.Process
        self._worker_target = worker_target or (_run_pdf_render_worker if render_only else _run_docling_worker)
        self._max_workers = max(1, min(4 if render_only else 32, int(max_workers if max_workers is not None else os.getenv(f"{prefix}_MAX_WORKERS", "2" if render_only else "4"))))
        self._max_queue = max(1, int(max_queue if max_queue is not None else os.getenv(f"{prefix}_MAX_QUEUE", "12" if render_only else "20")))
        self._target = self._max_workers
        self._reserve = max(0, int(os.getenv("RAG_PDF_MEMORY_RESERVE_MB", "1024"))) * 1024 * 1024
        self._estimate = max(64 if render_only else 128, int(os.getenv(f"{prefix}_WORKER_MEMORY_MB", "192" if render_only else "1536"))) * 1024 * 1024
        self._cold_estimate = self._estimate
        self._admission_timeout = max(1, float(os.getenv(f"{prefix}_ADMISSION_TIMEOUT_SECONDS", "60")))
        self._failure_probe_after = 0.0
        self._max_rss = max(128 if render_only else 256, int(os.getenv(f"{prefix}_WORKER_MAX_RSS_MB", "512" if render_only else "3072"))) * 1024 * 1024
        self._max_documents = max(1, int(os.getenv(f"{prefix}_WORKER_MAX_DOCUMENTS", "100" if render_only else "20")))
        # Rendering is short interactive work; do not inherit the OCR pool's
        # two-minute recovery delay when the host remains under CPU pressure.
        self._cooldown = max(1, float(os.getenv(f"{prefix}_RECOVERY_SECONDS", "5" if render_only else "120")))
        self._idle_seconds = max(1, float(os.getenv(f"{prefix}_WORKER_IDLE_SECONDS", "60" if render_only else "300")))
        self._worker_threads = max(1, int(os.getenv(f"{prefix}_WORKER_THREADS", "1" if render_only else "2")))
        self._cpu_threshold = max(1.0, min(100.0, float(os.getenv("RAG_PDF_CPU_PRESSURE_THRESHOLD", "60"))))
        self._cpu_hold_seconds = max(1.0, float(os.getenv("RAG_PDF_CPU_PRESSURE_SECONDS", "10")))
        self._cpu_pressure_since = None
        self._cpu_blocked = False
        self._cpu_probe_after = 0.0
        self._memory_probe = memory_probe
        self._clock = clock
        self._recover_after = 0.0
        self._pressure_reason = None
        self._pool: dict[str, _WorkerRecord] = {}
        self._records: dict[str, _WorkerRecord] = {}
        self._queue = deque()
        self._waiting: dict[str, _QueuedParse] = {}
        self._closing = False
        self._monitor = None

    def _resources(self) -> dict:
        try:
            return self._memory_probe()
        except Exception:
            return {"availableBytes": None, "limitBytes": None, "pressureAvg10": 0.0}

    def note_resource_failure(self) -> None:
        self._target = max(1, self._target - 1)
        self._recover_after = self._clock() + self._cooldown
        self._pressure_reason = "worker_failure"
        self._failure_probe_after = self._clock() + self._cooldown

    def _admission_reason(self, resources: dict) -> Optional[str]:
        available = resources.get("availableBytes")
        if (available is not None and available < self._reserve + 128 * 1024 * 1024) or resources.get("pressureAvg10", 0) >= 10:
            return "memory_pressure"
        if not self._pool:
            if self._clock() < self._failure_probe_after:
                return "worker_failure_cooldown"
            # A historical warm-worker peak is a budget for ADDITIONAL model
            # copies. After all processes have been reaped, permit one measured
            # cold start using the configured baseline, still keeping reserve.
            if available is not None and available < self._reserve + self._cold_estimate:
                return "worker_memory_budget"
        return None

    def _block_admission(self, reason: str) -> None:
        self._pressure_reason = reason
        now = self._clock()
        for entry in list(self._queue):
            if entry.ready.done():
                self._queue.remove(entry)
                continue
            if entry.blocked_since is None:
                entry.blocked_since = now
            elif now - entry.blocked_since >= self._admission_timeout:
                self._queue.remove(entry)
                entry.ready.set_exception(DoclingWorkerError("DOCLING_RESOURCE_PRESSURE", "worker_queue", "ResourceUnavailable"))

    def _update_target(self, resources: dict) -> None:
        available = resources.get("availableBytes")
        pressure = resources.get("pressureAvg10", 0.0)
        cpu_pressure = resources.get("cpuPressureAvg10")
        now = self._clock()
        if cpu_pressure is not None and cpu_pressure >= self._cpu_threshold:
            if self._cpu_pressure_since is None:
                self._cpu_pressure_since = now
            sustained = now - self._cpu_pressure_since >= self._cpu_hold_seconds
            if sustained and not self._cpu_blocked:
                self._cpu_probe_after = now + self._cooldown
                self._target = max(1, self._target - 1)
            self._cpu_blocked = sustained
        else:
            self._cpu_pressure_since = None
            self._cpu_blocked = False
        if (available is not None and available < self._reserve) or pressure >= 10:
            if now >= self._recover_after:
                self._target = max(1, min(self._target - 1, max(1, self.active_count())))
            self._recover_after = now + self._cooldown
            self._pressure_reason = "memory_pressure"
        elif self._cpu_blocked:
            # Finish running work, then reconsider. One probe after the cooldown
            # avoids permanent starvation if an unrelated host workload keeps
            # PSI high; memory admission still applies to that probe.
            self._recover_after = now + self._cooldown
            self._pressure_reason = "cpu_pressure"
        elif now >= self._recover_after:
            if self._target < self._max_workers and self._queue:
                self._target += 1
                self._recover_after = now + self._cooldown
            self._pressure_reason = None
        elif self._pressure_reason == "cpu_pressure":
            self._pressure_reason = "cpu_cooldown"

    async def _watch(self) -> None:
        try:
            while not self._closing and (self._pool or self._queue):
                resources = self._resources()
                self._update_target(resources)
                # Free idle model memory under pressure; running work is allowed
                # to finish. Cancellation/timeout explicitly retires its worker.
                for record in list(self._pool.values()):
                    if record.identity is None and (not record.process.is_alive() or
                            self._pressure_reason == "memory_pressure" or len(self._pool) > self._target or
                            self._clock() - record.last_used >= self._idle_seconds):
                        await self._retire(record)
                self._drain(self._resources())
                await asyncio.sleep(0.2)
        finally:
            self._monitor = None

    def _ensure_monitor(self) -> None:
        if self._monitor is None or self._monitor.done():
            self._monitor = asyncio.create_task(self._watch())

    def _spawn(self) -> _WorkerRecord:
        parent, child = self._context.Pipe()
        cancel_event = self._context.Event()
        worker_id = uuid.uuid4().hex
        process = self._process_factory(target=self._worker_target, args=(child, cancel_event),
                                        name=f"{self._worker_name}-{worker_id[:12]}", daemon=True)
        record = _WorkerRecord(worker_id, process, parent, cancel_event)
        try:
            process.start()
        except BaseException:
            parent.close()
            child.close()
            raise
        child.close()
        self._pool[worker_id] = record
        return record

    def _drain(self, resources: Optional[dict] = None) -> None:
        resources = resources or self._resources()
        self._update_target(resources)
        while not self._closing and self.active_count() < self._target and self._queue:
            if self._queue[0].ready.done():
                self._queue.popleft()
                continue
            available = resources.get("availableBytes")
            reason = self._admission_reason(resources)
            if reason:
                self._block_admission(reason)
                break
            if self._cpu_blocked and (self.active_count() or self._clock() < self._cpu_probe_after):
                self._block_admission("cpu_pressure")
                break
            idle = next((record for record in self._pool.values()
                         if record.identity is None and not record.retiring and not record.stopped and record.process.is_alive()), None)
            if idle is None:
                # Serialize cold starts: learn actual RSS before loading another
                # model set instead of starting four unmeasured copies at once.
                if available is None and self._pool:
                    self._pressure_reason = "memory_unknown"
                    break
                if len(self._pool) >= self._target or any(record.starting for record in self._pool.values()):
                    break
                estimate = self._estimate if self._pool else self._cold_estimate
                if available is not None and available < self._reserve + estimate:
                    self._block_admission("worker_memory_budget")
                    break
                entry = self._queue.popleft()
                try:
                    idle = self._spawn()
                except Exception as error:
                    self.note_resource_failure()
                    entry.ready.set_exception(DoclingWorkerError("DOCLING_WORKER_FAILED", "worker_init", type(error).__name__))
                    continue
            else:
                entry = self._queue.popleft()
            for waiting in self._queue:
                waiting.blocked_since = None
            idle.identity = entry.identity
            self._records[entry.identity.key] = idle
            entry.ready.set_result(idle)
            if self._cpu_blocked:
                self._cpu_probe_after = self._clock() + self._cooldown
            # Account for the reservation before another process can be started.
            if idle.starting:
                break

    async def _admit(self, identity: DoclingWorkerIdentity) -> _WorkerRecord:
        if self._closing:
            raise DoclingWorkerCancelledError()
        if identity.key in self._waiting or identity.key in self._records:
            raise DoclingWorkerError("DOCLING_WORKER_ALREADY_RUNNING", "worker_init", "Conflict")
        if self.queued_count() >= self._max_queue:
            raise DoclingWorkerError("DOCLING_PARSE_QUEUE_FULL", "worker_queue", "Busy")
        entry = _QueuedParse(identity, asyncio.get_running_loop().create_future())
        self._waiting[identity.key] = entry
        self._queue.append(entry)
        self._ensure_monitor()
        self._drain()
        try:
            record = await asyncio.shield(entry.ready)
            if entry.cancelled:
                raise DoclingWorkerCancelledError()
            return record
        except BaseException:
            if entry.ready.done() and not entry.ready.cancelled() and entry.ready.exception() is None:
                record = entry.ready.result()
                await self._retire(record)
                self._records.pop(identity.key, None)
            else:
                entry.ready.cancel()
                try:
                    self._queue.remove(entry)
                except ValueError:
                    pass
            if entry.cancelled:
                raise DoclingWorkerCancelledError() from None
            raise
        finally:
            self._waiting.pop(identity.key, None)

    def _stop(self, record: _WorkerRecord) -> dict:
        with record.stop_lock:
            if not record.stopped:
                record.stopped = True
                record.cancel_event.set()
                if record.identity is None:
                    try:
                        record.connection.send(None)
                    except (OSError, EOFError):
                        pass
                record.process.join(self._cooperative_grace_seconds)
                terminated = record.process.is_alive()
                if terminated:
                    record.process.terminate()
                    record.process.join(self._terminate_grace_seconds)
                killed = record.process.is_alive()
                if killed:
                    record.process.kill()
                    record.process.join(max(1.0, self._terminate_grace_seconds))
                record.connection.close()
            else:
                terminated = killed = False
            reaped = not record.process.is_alive()
            return {"workerId": record.worker_id, "pid": record.process.pid,
                    "terminated": terminated, "killed": killed, "reaped": reaped}

    async def _retire(self, record: _WorkerRecord) -> dict:
        # Reserve this process synchronously on the event loop. _stop runs in a
        # thread, so setting only its stopped flag there leaves a window where
        # another admission can assign the idle process before it is killed.
        record.retiring = True
        result = await asyncio.to_thread(self._stop, record)
        if result["reaped"]:
            self._pool.pop(record.worker_id, None)
        return result

    async def parse(self, identity: DoclingWorkerIdentity, source_path: Path, filename: str, result_path: Path,
                    *, operation: str = "parse", page: Optional[int] = None, locate: bool = True) -> dict:
        if operation not in ("parse", "preview") or (operation == "preview" and
                (isinstance(page, bool) or not isinstance(page, int) or page < 1 or not isinstance(locate, bool))) or (
                self._render_only and (operation != "preview" or locate is not False)):
            raise DoclingWorkerError("PDF_PREVIEW_INVALID_REQUEST", "preview", "InvalidInput")
        record = await self._admit(identity)
        reusable = False
        try:
            result_path.unlink(missing_ok=True)
            record.connection.send({"taskId": identity.key, "sourcePath": str(source_path),
                                    "filename": filename, "resultPath": str(result_path),
                                    "operation": operation, **({"page": page, "locate": locate} if operation == "preview" else {})})
            while True:
                if record.cancel_event.is_set():
                    raise DoclingWorkerCancelledError()
                try:
                    message = record.connection.recv() if record.connection.poll() else None
                except (EOFError, OSError):
                    message = None
                if message:
                    if message.get("type") == "ready":
                        record.starting = False
                        self._estimate = max(self._estimate, int(_rss_bytes(record.process.pid) * 1.25))
                        self._drain()
                    elif message.get("type") == "done" and message.get("taskId") == identity.key:
                        payload = json.loads(result_path.read_text(encoding="utf-8"))
                        if payload.get("ok") is not True or not isinstance(payload.get("document"), dict):
                            raise DoclingWorkerError("DOCLING_WORKER_FAILED", "worker_execution", "InvalidWorkerResult")
                        record.documents += 1
                        rss = _rss_bytes(record.process.pid)
                        self._estimate = max(self._estimate, int(rss * 1.25))
                        reusable = record.documents < self._max_documents and rss < self._max_rss
                        return payload["document"]
                    elif message.get("type") == "failed":
                        raise DoclingWorkerError(str(message.get("code") or "DOCLING_PARSE_FAILED"),
                                                 str(message.get("stage") or "parse"),
                                                 str(message.get("errorType") or "WorkerError"))
                    else:
                        raise DoclingWorkerError("DOCLING_WORKER_FAILED", "worker_execution", "UnexpectedWorkerMessage")
                elif not record.process.is_alive():
                    raise DoclingWorkerError("DOCLING_WORKER_FAILED", "worker_execution", "WorkerExited")
                await asyncio.sleep(0.05)
        except DoclingWorkerError as error:
            if error.error_type in ("MemoryError", "WorkerExited") or error.stage in ("worker_execution", "worker_init", "model_init"):
                self.note_resource_failure()
            raise
        except (BrokenPipeError, EOFError, OSError) as error:
            if record.cancel_event.is_set():
                raise DoclingWorkerCancelledError() from None
            self.note_resource_failure()
            raise DoclingWorkerError("DOCLING_WORKER_FAILED", "worker_execution", type(error).__name__) from None
        finally:
            if not reusable or record.cancel_event.is_set() or self._closing:
                await self._retire(record)
            self._records.pop(identity.key, None)
            record.identity = None
            record.last_used = self._clock()
            result_path.unlink(missing_ok=True)
            self._drain()

    async def cancel(self, identity: DoclingWorkerIdentity) -> dict:
        entry = self._waiting.get(identity.key)
        if entry and not entry.ready.done():
            entry.cancelled = True
            entry.ready.cancel()
            try:
                self._queue.remove(entry)
            except ValueError:
                pass
            return {"status": "CANCEL_ACCEPTED", "workerId": None, "reaped": True}
        record = self._records.get(identity.key)
        if not record or record.identity != identity:
            return {"status": "NOT_RUNNING", "workerId": None, "reaped": True}
        return {"status": "CANCEL_ACCEPTED", **await self._retire(record)}

    async def shutdown(self) -> None:
        self._closing = True
        for entry in list(self._waiting.values()):
            entry.cancelled = True
            if not entry.ready.done():
                entry.ready.cancel()
        self._queue.clear()
        if self._pool:
            await asyncio.gather(*(self._retire(record) for record in list(self._pool.values())))
        if self._monitor:
            self._monitor.cancel()
            await asyncio.gather(self._monitor, return_exceptions=True)

    def active_count(self) -> int:
        return len(self._records)

    def queued_count(self) -> int:
        return sum(not entry.ready.done() for entry in self._waiting.values())

    def health(self) -> dict:
        resources = self._resources()
        reason = self._admission_reason(resources)
        return {"configuredConcurrency": self._max_workers, "targetConcurrency": self._target,
                "active": self.active_count(), "queued": self.queued_count(),
                "processes": len(self._pool), "idle": sum(record.identity is None and not record.retiring for record in self._pool.values()),
                "retiring": sum(record.retiring for record in self._pool.values()),
                "workerKind": self._worker_name, "workerThreads": self._worker_threads,
                "memoryReserveBytes": self._reserve, "estimatedWorkerBytes": self._estimate,
                "coldStartWorkerBytes": self._cold_estimate,
                "acceptingParses": not self._closing and reason is None and self.queued_count() < self._max_queue,
                "admissionTimeoutSeconds": self._admission_timeout,
                "cpuPressureThreshold": self._cpu_threshold, "cpuPressureHoldSeconds": self._cpu_hold_seconds,
                "admissionReason": reason or (self._pressure_reason if self._queue or self._cpu_blocked else None), **resources}


class PdfRenderWorkerRegistry(DoclingWorkerRegistry):
    """Independent small queue/process budget, with the same scoped cancellation."""
    def __init__(self, **kwargs):
        super().__init__(worker_kind="pdf-render", **kwargs)
