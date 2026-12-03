#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
source_dir=${1:?Specify a complete backup directory}
project=${COMPOSE_PROJECT_NAME:-loreferry}
[ -z "$(docker compose ps --status running -q 2>/dev/null || true)" ] || { echo 'Stop the target stack before restore' >&2; exit 1; }
(cd "$source_dir" && sha256sum -c SHA256SUMS)
[ ! -e .env ] || cmp -s .env "$source_dir/environment" || { echo 'Target configuration differs. Use an empty installation.' >&2; exit 1; }
for service in mongo postgres search app; do
  tar -tzf "$source_dir/$service.tgz" >/dev/null
  if docker volume inspect "${project}_${service}" >/dev/null 2>&1; then
    echo "Choose a fresh Compose project. Volume ${project}_${service} already exists." >&2
    exit 1
  fi
done
umask 077
[ -f .env ] || cp "$source_dir/environment" .env
for service in mongo postgres search app; do
  volume="${project}_${service}"
  docker volume create --label "com.docker.compose.project=$project" --label "com.docker.compose.volume=$service" "$volume" >/dev/null
  docker run --rm -i --pull never --network none --mount "type=volume,source=$volume,target=/snapshot,volume-nocopy" --entrypoint tar mongo:8.0@sha256:9441accde1ef1963cd2c03f8b375d0e68fd0eec1ee087fb5735a4a688023e4f4 -C /snapshot -xzf - <"$source_dir/$service.tgz"
done
echo 'Restore complete. Set the public URL and port for the target before starting.'
