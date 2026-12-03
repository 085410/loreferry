#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
./scripts/init-env.sh
docker compose pull mongo
docker compose build "$@"
