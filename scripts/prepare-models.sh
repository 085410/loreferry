#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
if command -v python3 >/dev/null; then
  exec python3 scripts/prepare-models.py
fi
mkdir -p models
docker compose run --rm --no-deps --user "$(id -u):$(id -g)" \
  -e HTTP_PROXY -e HTTPS_PROXY -e ALL_PROXY -e NO_PROXY \
  -v "$PWD/scripts:/prepare/scripts:ro" -v "$PWD/deploy:/prepare/deploy:ro" \
  -v "$PWD/models:/prepare/models:rw" parser python /prepare/scripts/prepare-models.py
