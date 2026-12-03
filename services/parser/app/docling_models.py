# Adapted independently from RateChat Plus / LibreChat; see LICENSE.upstream.
"""Offline Docling model preparation and readiness checks.

The normal RAG runtime must never download parser models.  Downloads are only
performed by the explicit maintenance script which writes into the persistent
model volume.
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from importlib import import_module
from importlib.metadata import PackageNotFoundError, version
from pathlib import Path
from typing import Callable, Optional


DOCLING_EXPECTED_VERSION = "2.142.0"
DEFAULT_HF_HOME = Path("/app/.cache/huggingface")
DEFAULT_ARTIFACTS_DIRECTORY = "docling-artifacts"
TABLEFORMER_ACCURATE_FILENAME = "tableformer_accurate.safetensors"
TABLEFORMER_MIN_WEIGHT_BYTES = 1024 * 1024
SAFETENSORS_MAX_HEADER_BYTES = 16 * 1024 * 1024
RAPIDOCR_DIRECTORY = "RapidOcr"
RAPIDOCR_MANIFEST_FILENAME = ".loreferry-onnxruntime-ch.json"
RAPIDOCR_BACKEND = "onnxruntime"
RAPIDOCR_LANGUAGE = "ch"
RAPIDOCR_FAMILY = "rapidocr-onnxruntime-ch"


@dataclass(frozen=True)
class DoclingModelReadiness:
    cache_path: Path
    artifacts_path: Path
    docling_version: Optional[str]
    missing_families: tuple[str, ...]

    @property
    def ready(self) -> bool:
        return (
            self.docling_version == DOCLING_EXPECTED_VERSION
            and not self.missing_families
        )


class DoclingModelsNotReadyError(RuntimeError):
    code = "DOCLING_MODELS_NOT_READY"
    stage = "model_readiness"

    def __init__(self, readiness: DoclingModelReadiness):
        self.readiness = readiness
        self.code = (
            "OCR_MODELS_NOT_READY"
            if readiness.missing_families == (RAPIDOCR_FAMILY,)
            else "DOCLING_MODELS_NOT_READY"
        )
        self.stage = (
            "ocr_model_readiness"
            if self.code == "OCR_MODELS_NOT_READY"
            else "model_readiness"
        )
        missing = ", ".join(readiness.missing_families) or "docling_version"
        super().__init__(f"Docling models are not ready: {missing}")


class DoclingModelPrepareError(RuntimeError):
    code = "DOCLING_MODEL_PREPARE_FAILED"

    def __init__(
        self,
        message: str,
        *,
        failed_family: str = "docling",
        sanitized_reason: str = "model-preparation-failed",
    ):
        self.failed_family = failed_family
        self.sanitized_reason = sanitized_reason
        super().__init__(message)


def get_hf_home() -> Path:
    return Path(os.getenv("HF_HOME", str(DEFAULT_HF_HOME))).expanduser()


def get_docling_artifacts_path() -> Path:
    configured = (os.getenv("LOREFERRY_DOCLING_MODELS_PATH") or os.getenv("DOCLING_ARTIFACTS_PATH", "")).strip()
    return (
        Path(configured).expanduser()
        if configured
        else get_hf_home() / DEFAULT_ARTIFACTS_DIRECTORY
    )


def _installed_docling_version() -> Optional[str]:
    try:
        import_module("docling")
        return version("docling-slim")
    except (ImportError, PackageNotFoundError):
        return None


def _has_nonempty_file(directory: Path, patterns: tuple[str, ...]) -> bool:
    for pattern in patterns:
        matches = directory.glob(pattern)
        if any(path.is_file() and path.stat().st_size > 0 for path in matches):
            return True
    return False


def _layout_ready(artifacts_path: Path) -> bool:
    model_path = artifacts_path / "docling-project--docling-layout-heron"
    return (
        (model_path / "config.json").is_file()
        and (model_path / "preprocessor_config.json").is_file()
        and _has_nonempty_file(
            model_path,
            ("*.safetensors", "pytorch_model*.bin"),
        )
    )


def _valid_safetensors_header(weight_path: Path) -> bool:
    """Validate the safetensors envelope without loading model tensor data."""
    if not weight_path.is_file():
        return False
    file_size = weight_path.stat().st_size
    if file_size < TABLEFORMER_MIN_WEIGHT_BYTES:
        return False
    try:
        with weight_path.open("rb") as source:
            header_size_bytes = source.read(8)
            if len(header_size_bytes) != 8:
                return False
            header_size = int.from_bytes(header_size_bytes, "little")
            if header_size <= 0 or header_size > SAFETENSORS_MAX_HEADER_BYTES:
                return False
            if 8 + header_size >= file_size:
                return False
            header = json.loads(source.read(header_size).decode("utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return False
    if not isinstance(header, dict):
        return False

    data_size = file_size - 8 - header_size
    tensor_count = 0
    for name, tensor in header.items():
        if name == "__metadata__":
            continue
        if not isinstance(tensor, dict):
            return False
        offsets = tensor.get("data_offsets")
        if (
            not isinstance(tensor.get("dtype"), str)
            or not isinstance(tensor.get("shape"), list)
            or not isinstance(offsets, list)
            or len(offsets) != 2
            or any(isinstance(offset, bool) or not isinstance(offset, int) for offset in offsets)
            or offsets[0] < 0
            or offsets[0] > offsets[1]
            or offsets[1] > data_size
        ):
            return False
        tensor_count += 1
    return tensor_count > 0


def _tableformer_ready(artifacts_path: Path) -> bool:
    model_path = (
        artifacts_path
        / "docling-project--docling-models"
        / "model_artifacts"
        / "tableformer"
        / "accurate"
    )
    weight_path = model_path / TABLEFORMER_ACCURATE_FILENAME
    return (
        (model_path / "tm_config.json").is_file()
        and _valid_safetensors_header(weight_path)
    )


def resolve_required_rapidocr_artifacts(artifacts_path: Path) -> tuple[Path, ...]:
    """Resolve exactly the files Docling 2.142.0 opens for offline RapidOCR.

    Docling's RapidOCR APIs are currently private.  Keep that compatibility
    boundary isolated here so preparation, maintenance checks, and runtime
    readiness cannot drift into separate filename assumptions.
    """
    from docling.models.stages.ocr.rapid_ocr_model import (
        _backend_to_engine_type,
        _rapidocr_artifacts,
        _resolve_rapidocr,
    )

    resolved = _resolve_rapidocr(RAPIDOCR_LANGUAGE, RAPIDOCR_BACKEND)
    if resolved.ppocr_version is None or resolved.rapidocr_code is None:
        raise RuntimeError("RapidOCR resolver returned an incomplete model spec")
    engine = _backend_to_engine_type(RAPIDOCR_BACKEND)
    artifacts = _rapidocr_artifacts(
        artifacts_path / RAPIDOCR_DIRECTORY,
        engine,
        resolved.ppocr_version,
        resolved.rapidocr_code,
    )
    required_files = {
        Path(file_path)
        for artifact in artifacts.values()
        for file_path in artifact.files
    }
    if not required_files:
        raise RuntimeError("RapidOCR resolver returned no required artifacts")
    return tuple(sorted(required_files, key=str))


def _required_files_are_nonempty(required_files: tuple[Path, ...]) -> bool:
    try:
        return bool(required_files) and all(
            path.is_file() and path.stat().st_size > 0 for path in required_files
        )
    except OSError:
        return False


def _rapidocr_manifest_entries(manifest: object) -> Optional[list[object]]:
    if not isinstance(manifest, dict):
        return None
    files = manifest.get("files")
    if isinstance(files, list):
        return files

    # Accept manifests produced by the first RateChat OCR implementation.  The
    # resolver-required entries are still verified below; extra legacy entries
    # (including a dictionary Docling no longer requires) are ignored.
    models = manifest.get("models")
    dictionaries = manifest.get("dictionaries")
    if not isinstance(models, list) or not isinstance(dictionaries, list):
        return None
    return [*models, *dictionaries]


def _rapidocr_manifest_matches(
    artifacts_path: Path,
    required_files: tuple[Path, ...],
) -> bool:
    manifest_path = artifacts_path / RAPIDOCR_DIRECTORY / RAPIDOCR_MANIFEST_FILENAME
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return False
    if (
        not isinstance(manifest, dict)
        or manifest.get("backend") != RAPIDOCR_BACKEND
        or manifest.get("language") != RAPIDOCR_LANGUAGE
    ):
        return False
    entries = _rapidocr_manifest_entries(manifest)
    if entries is None:
        return False

    recorded_sizes: dict[str, int] = {}
    for entry in entries:
        if not isinstance(entry, dict):
            return False
        relative_path = entry.get("path")
        expected_size = entry.get("size")
        if (
            not isinstance(relative_path, str)
            or isinstance(expected_size, bool)
            or not isinstance(expected_size, int)
            or expected_size <= 0
        ):
            return False
        recorded_sizes[relative_path] = expected_size

    artifacts_root = artifacts_path.resolve()
    for required_file in required_files:
        candidate = required_file.resolve()
        if not candidate.is_relative_to(artifacts_root):
            return False
        relative_path = str(candidate.relative_to(artifacts_root))
        try:
            if recorded_sizes.get(relative_path) != candidate.stat().st_size:
                return False
        except OSError:
            return False
    return True


def _write_rapidocr_manifest(artifacts_path: Path) -> None:
    """Record resolver-required artifacts for optional cache integrity checks."""
    try:
        required_files = resolve_required_rapidocr_artifacts(artifacts_path)
    except Exception as error:
        raise DoclingModelPrepareError(
            "Unable to resolve RapidOCR ONNX Chinese artifacts",
            failed_family=RAPIDOCR_FAMILY,
            sanitized_reason=f"resolver-failed:{type(error).__name__}",
        ) from error
    if not _required_files_are_nonempty(required_files):
        raise DoclingModelPrepareError(
            "Resolver-required RapidOCR ONNX Chinese artifacts are incomplete",
            failed_family=RAPIDOCR_FAMILY,
            sanitized_reason="resolver-required-artifact-missing-or-empty",
        )

    artifacts_root = artifacts_path.resolve()
    files = []
    for required_file in required_files:
        candidate = required_file.resolve()
        if not candidate.is_relative_to(artifacts_root):
            raise DoclingModelPrepareError(
                "RapidOCR resolver returned an artifact outside artifacts_path",
                failed_family=RAPIDOCR_FAMILY,
                sanitized_reason="resolver-artifact-outside-cache",
            )
        files.append(
            {
                "path": str(candidate.relative_to(artifacts_root)),
                "size": candidate.stat().st_size,
            }
        )
    manifest_path = artifacts_path / RAPIDOCR_DIRECTORY / RAPIDOCR_MANIFEST_FILENAME
    manifest_path.write_text(
        json.dumps(
            {
                "backend": RAPIDOCR_BACKEND,
                "language": RAPIDOCR_LANGUAGE,
                "files": files,
            },
            sort_keys=True,
        ),
        encoding="utf-8",
    )


def _rapidocr_ready(artifacts_path: Path) -> bool:
    try:
        required_files = resolve_required_rapidocr_artifacts(artifacts_path)
    except Exception:
        return False
    if not _required_files_are_nonempty(required_files):
        return False

    manifest_path = artifacts_path / RAPIDOCR_DIRECTORY / RAPIDOCR_MANIFEST_FILENAME
    if not manifest_path.exists():
        return True
    return _rapidocr_manifest_matches(artifacts_path, required_files)


def check_docling_models(
    artifacts_path: Optional[Path] = None,
    *,
    version_getter: Callable[[], Optional[str]] = _installed_docling_version,
) -> DoclingModelReadiness:
    """Import-check Docling and inspect local files without downloading or mutation."""
    resolved_artifacts = artifacts_path or get_docling_artifacts_path()
    missing = []
    installed_version = version_getter()
    if installed_version != DOCLING_EXPECTED_VERSION:
        missing.append(f"docling-slim=={DOCLING_EXPECTED_VERSION}")
    if not _layout_ready(resolved_artifacts):
        missing.append("layout")
    if not _tableformer_ready(resolved_artifacts):
        missing.append("tableformer-accurate")
    if not _rapidocr_ready(resolved_artifacts):
        missing.append(RAPIDOCR_FAMILY)
    return DoclingModelReadiness(
        cache_path=get_hf_home(),
        artifacts_path=resolved_artifacts,
        docling_version=installed_version,
        missing_families=tuple(missing),
    )


def require_docling_models_ready(
    artifacts_path: Optional[Path] = None,
) -> DoclingModelReadiness:
    readiness = check_docling_models(artifacts_path)
    if not readiness.ready:
        raise DoclingModelsNotReadyError(readiness)
    return readiness


def format_readiness(readiness: DoclingModelReadiness) -> str:
    state = "DOCLING_MODELS_READY" if readiness.ready else "DOCLING_MODELS_NOT_READY"
    ocr_state = (
        "OCR_MODELS_NOT_READY"
        if RAPIDOCR_FAMILY in readiness.missing_families
        else "OCR_MODELS_READY"
    )
    missing = (
        ",".join(readiness.missing_families)
        if readiness.missing_families
        else "none"
    )
    return "\n".join(
        (
            state,
            ocr_state,
            f"doclingVersion={readiness.docling_version or 'not-installed'}",
            f"cachePath={readiness.cache_path}",
            f"artifactsPath={readiness.artifacts_path}",
            f"requiredFamilies=layout,tableformer-accurate,{RAPIDOCR_FAMILY}",
            f"missingFamilies={missing}",
        )
    )
