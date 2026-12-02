#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
version=$(node -p 'require("./package.json").version')
if [ "${1:-}" = --offline ]; then
  : "${WEB_RUNTIME:?Set WEB_RUNTIME to an approved local /app/node_modules runtime image}"
  : "${PARSER_RUNTIME:?Set PARSER_RUNTIME to the approved Debian 13 Python runtime image}"
  npm run build
  docker build --pull=false -f deploy/Dockerfile.web-runtime --build-arg "WEB_RUNTIME=$WEB_RUNTIME" -t "loreferry-web:$version" .
  docker build --pull=false -f deploy/Dockerfile.parser-runtime --build-arg "PARSER_RUNTIME=$PARSER_RUNTIME" -t "loreferry-parser:$version" .
else
  docker compose build
fi
