#!/bin/sh
# Explicit operator download. Runtime requests always use offline models.
set -eu
cd "$(dirname "$0")/.."
mkdir -p models
docker compose run --rm --no-deps --user "$(id -u):$(id -g)" \
  -e HF_HUB_OFFLINE=0 -e TRANSFORMERS_OFFLINE=0 -e HF_DATASETS_OFFLINE=0 \
  -e HTTP_PROXY -e HTTPS_PROXY -e ALL_PROXY -e NO_PROXY \
  -v "$PWD/models:/models:rw" parser python -c '
from pathlib import Path
from docling.utils.model_downloader import download_models
from app.docling_models import require_docling_models_ready
directory = Path("/models/docling-artifacts")
download_models(output_dir=directory, with_layout=True, with_tableformer=True,
                with_code_formula=False, with_picture_classifier=False,
                with_rapidocr=True, rapidocr_models=["onnxruntime:ch"])
require_docling_models_ready(directory)'
