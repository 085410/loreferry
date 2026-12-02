#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
./scripts/init-env.sh
if [ ! -d models/docling-artifacts ]; then
  echo 'Prepare the offline model cache first. See the deployment guide.' >&2
  exit 1
fi
docker compose up -d --no-build --pull never --wait
