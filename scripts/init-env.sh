#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
umask 077
if [ -e .env ]; then echo 'Using existing .env'; exit 0; fi
# Generate the entire file before making it visible. Keep existing keys on concurrent setup.
f=$(mktemp .env.new.XXXXXX)
trap 'rm -f "$f"' EXIT
while IFS= read -r line; do
  case "$line" in
    MONGO_PASSWORD=|POSTGRES_PASSWORD=|MEILI_KEY=|INTERNAL_TOKEN=|ENCRYPTION_KEY=) printf '%s=%s\n' "${line%=*}" "$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')" ;;
    *) printf '%s\n' "$line" ;;
  esac
done < .env.example > "$f"
ln "$f" .env
