#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

usage() {
  cat <<'TEXT'
Usage: scripts/install.sh [--build | --images IMAGE_LOCK] [up|status|stop|restart|down]
Without --build, use the published Linux amd64 image lock for this release.
TEXT
}

die() { printf '%s\n' "$*" >&2; exit 1; }

mode=images
lock=deploy/images-linux-amd64.lock
case "${1:-}" in
  --help|-h) usage; exit 0 ;;
  --build) mode=source; shift ;;
  --images)
    [ "$#" -ge 2 ] || die 'Provide a path after --images.'
    lock=$2
    shift 2
    ;;
esac
action=${1:-up}
[ "$#" -le 1 ] || die 'Run scripts/install.sh --help for usage.'
case "$action" in up|status|stop|restart|down) ;; *) die "Unknown action $action." ;; esac

command -v docker >/dev/null 2>&1 || die 'Docker Engine and the Docker Compose plugin are required.'
docker compose version >/dev/null 2>&1 || die 'The Docker Compose plugin is missing.'
platform=$(docker info --format '{{.OSType}}/{{.Architecture}}') || die 'Could not reach the Docker Engine.'
case "$platform" in linux/amd64|linux/x86_64) ;; *) die "This installer targets Linux amd64. Detected $platform." ;; esac

if [ "$mode" = images ]; then
  [ -f "$lock" ] || die 'This checkout has no published image lock. Run ./scripts/install.sh --build to build from source.'
  unset LOREFERRY_WEB_IMAGE LOREFERRY_PARSER_IMAGE LOREFERRY_POSTGRES_IMAGE LOREFERRY_SEARCH_IMAGE
  seen=' '
  while read -r service digest extra || [ -n "${service:-}" ]; do
    case "$service" in ''|\#*) continue ;; esac
    [ -z "$extra" ] || die "Unexpected field in the image lock for $service."
    printf '%s\n' "$digest" | grep -Eq '^[a-z0-9][a-z0-9.:/_-]*/[a-z0-9][a-z0-9._/-]*@sha256:[a-f0-9]{64}$' ||
      die "The image lock entry for $service must use an immutable SHA-256 digest."
    case "$service" in
      web) var=LOREFERRY_WEB_IMAGE ;;
      parser) var=LOREFERRY_PARSER_IMAGE ;;
      postgres) var=LOREFERRY_POSTGRES_IMAGE ;;
      search) var=LOREFERRY_SEARCH_IMAGE ;;
      *) die "Unknown service $service in the image lock." ;;
    esac
    case "$seen" in *" $service "*) die "Duplicate image lock entry for $service." ;; esac
    seen="$seen$service "
    export "$var=$digest"
  done < "$lock"
  [ -n "${LOREFERRY_WEB_IMAGE:-}" ] && [ -n "${LOREFERRY_PARSER_IMAGE:-}" ] &&
    [ -n "${LOREFERRY_POSTGRES_IMAGE:-}" ] && [ -n "${LOREFERRY_SEARCH_IMAGE:-}" ] ||
    die 'The image lock must list web, parser, postgres and search.'
  set -- -f compose.yaml -f deploy/prebuilt.compose.yaml
else
  set -- -f compose.yaml
fi

if [ "$action" = up ]; then
  ./scripts/init-env.sh
else
  [ -f .env ] || die 'This directory has no initialized deployment.'
fi
docker compose "$@" config --quiet

case "$action" in
  status) exec docker compose "$@" ps ;;
  stop) exec docker compose "$@" stop ;;
  down) exec docker compose "$@" down ;;
  restart)
    docker compose "$@" stop
    exec docker compose "$@" up -d --no-build --pull never --wait --wait-timeout 300
    ;;
esac

port=$(docker compose "$@" config --environment | awk -F= '$1=="LOREFERRY_HTTP_PORT" {print $2}')
port=${port:-4280}
hex_port=$(printf '%s\n' "$port" | awk '/^[0-9]+$/ && $0+0>=1 && $0+0<=65535 { printf "%04X", $0+0 }')
[ -n "$hex_port" ] || die "Invalid LOREFERRY_HTTP_PORT $port."
current_port=$(docker compose "$@" port web 4280 2>/dev/null || :)
if [ -z "$current_port" ] && awk -v port="$hex_port" '$4 == "0A" && $2 ~ (":" port "$") {found=1} END {exit !found}' /proc/net/tcp /proc/net/tcp6; then
  die "Port $port is in use. Set LOREFERRY_HTTP_PORT and LOREFERRY_PUBLIC_URL in .env."
fi

started=$(date +%s)
if [ "$mode" = source ]; then
  ./scripts/build-images.sh
  printf 'Image build completed in %s s.\n' "$(( $(date +%s) - started ))"
else
  docker compose "$@" pull --policy missing
  printf 'Image pull completed in %s s.\n' "$(( $(date +%s) - started ))"
fi
started=$(date +%s)
./scripts/prepare-models.sh --docker "$@"
printf 'Model preparation completed in %s s.\n' "$(( $(date +%s) - started ))"
started=$(date +%s)
docker compose "$@" up -d --no-build --pull never --wait --wait-timeout 300
printf 'All services healthy in %s s.\n' "$(( $(date +%s) - started ))"
url=$(docker compose "$@" config --environment | awk -F= '$1=="LOREFERRY_PUBLIC_URL" {sub(/^[^=]*=/,"");print}')
printf '\nOpen %s\n' "${url:-http://127.0.0.1:$port}"
