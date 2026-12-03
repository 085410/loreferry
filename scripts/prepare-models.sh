#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
if [ "${1:-}" = --docker ]; then
  shift
elif command -v python3 >/dev/null; then
  exec python3 scripts/prepare-models.py
fi
model_user="$(id -u):$(id -g)"
if docker info --format '{{range .SecurityOptions}}{{println .}}{{end}}' | grep -q 'name=rootless'; then
  # Container UID 0 maps to the invoking user in a rootless daemon.
  model_user=0:0
fi
resolved=$(docker compose "$@" config parser)
image=$(printf '%s\n' "$resolved" | awk '
  /^  [^ ]/ {parser=($0=="  parser:")}
  parser && /^    image: / {sub(/^    image: /,""); print; exit}
')
[ -n "$image" ] || { echo 'The Compose configuration has no parser image.' >&2; exit 1; }
mkdir -p models
# Model downloads run in a throwaway container with outbound access.
# The running parser stays on its internal network without Internet access.
docker run --rm --pull never --network bridge --user "$model_user" \
  --cap-drop ALL --security-opt no-new-privileges --read-only --tmpfs /tmp \
  -e HTTP_PROXY -e HTTPS_PROXY -e ALL_PROXY -e NO_PROXY \
  -e http_proxy -e https_proxy -e all_proxy -e no_proxy \
  -v "$PWD/scripts/prepare-models.py:/prepare/scripts/prepare-models.py:ro" \
  -v "$PWD/deploy/models.lock.json:/prepare/deploy/models.lock.json:ro" \
  -v "$PWD/models:/prepare/models:rw" --entrypoint python "$image" /prepare/scripts/prepare-models.py
