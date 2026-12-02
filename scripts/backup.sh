#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
target=${1:?Specify an unused absolute backup directory}
case "$target" in /*) ;; *) echo 'Use an absolute backup path' >&2; exit 1;; esac
project=${COMPOSE_PROJECT_NAME:-loreferry}
[ -z "$(docker compose ps --status running -q)" ] || { echo 'Stop all Compose services for a consistent snapshot' >&2; exit 1; }
umask 077
mkdir "$target"
cp .env "$target/environment"
for service in mongo postgres search app; do
  volume="${project}_${service}"
  docker volume inspect "$volume" >/dev/null
  docker run --rm --pull never --network none --mount "type=volume,source=$volume,target=/snapshot,readonly,volume-nocopy" --entrypoint tar mongo:8.0.20 -C /snapshot -czf - . >"$target/$service.tgz"
done
(cd "$target" && sha256sum environment *.tgz > SHA256SUMS)
