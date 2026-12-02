# Deploy LoreFerry CE

## Run the prepared images

The tested installation uses Linux x86-64, Docker Engine 29.8.0, Compose 5.5.1 and OpenSSL. These are tested versions. Minimum versions and ARM64 remain unverified. The five services run on one host. Only the web port is published, on loopback.

Start in the LoreFerry checkout. For an offline installation, load the locally supplied application images and the three infrastructure tags from `compose.yaml` into Docker. Supply the approved model cache at `models/docling-artifacts/`. Keep model directories readable by container UID 65534. The web image runs as UID 1000. The private review checkout already has its model cache and images.

```sh
./scripts/init-env.sh
./scripts/start.sh
docker compose ps
docker compose logs --tail 100 web parser
```

Open **http://127.0.0.1:4280**. Create an account, connect chat and embedding models, and upload a document. No administrator password is embedded. Registration can be closed with `REGISTRATION_ENABLED=false` after provisioning the intended accounts.

## Build from source

These public-base recipes are provided for release validation. A completely clean Internet build on a second machine is outstanding. The measured deployment used the existing dependency runtime and offline model files. There is no published GHCR tag.

```sh
./scripts/init-env.sh
docker compose pull mongo postgres search
docker compose build
# Explicit network download, required only without a prepared model cache.
./scripts/prepare-models.sh
./scripts/start.sh
```

The web build uses the npm lockfile and Node 24.16. The Python build pins the parser and model interfaces. Model preparation downloads Docling layout, TableFormer and Chinese/multilingual ONNX OCR artifacts. Model license review is separate from source licensing. The normal parser opens the cache read-only and disables automatic model downloads. Docker build and model download need access to their respective registries. A proxy bound only to host loopback is unreachable inside a container.

## Local development

Install the locked packages in a fresh development checkout with `npm ci`, or use the already provisioned local dependency directory. Use an independent Compose project and stop its web container before running the development server on the same port. The following commands target a **new** development checkout whose published ports are free.

```sh
./scripts/init-env.sh
docker compose -f compose.yaml -f deploy/development.yaml up -d mongo postgres search parser
set -a
. ./.env
set +a
export MONGO_URL="mongodb://loreferry:${MONGO_PASSWORD}@127.0.0.1:27029/?authSource=admin"
npm run typecheck
npm run typecheck:client
npm run build
npm start
```

In another terminal with the same development variables, run `npm test`, `npm run test:integration` and `npm run test:browser`. The last two require running infrastructure. The browser suite uses Google Chrome at `/usr/bin/google-chrome`. The parser tests run with `python -m unittest discover -s tests` inside the parser runtime with its tests directory mounted. The optional Vite development UI uses port 4290. Development publishes MongoDB 27029, Meilisearch 7712, PostgreSQL 5444 and the parser 8012 on loopback.

## Operations

`docker compose stop` stops the processes. `docker compose start` starts the same containers. `docker compose down` removes the containers and network and retains the named volumes. Compose volume deletion permanently discards the associated data.

For upgrades, stop the stack, create a cold backup, retain the previous code and image versions, load or build the chosen version, and run `docker compose up -d --wait`. Verify a document, source preview and scoped MCP search before removing the old version. Restore the matched backup to a fresh project for rollback. For uninstall, use `docker compose down` and keep the backup and model cache under the operator's control.

For HTTPS, terminate TLS at a trusted reverse proxy, forward to the loopback web port, preserve the public Host header and set `LOREFERRY_PUBLIC_URL` to that exact HTTPS origin. Recreate web after changing the environment. Keep parser and storage ports private. Allow streaming responses on MCP and chat routes. Keep discovery and private-address restrictions enabled on shared hosts.

## Reproduce the private demonstration

Use a disposable Compose project and a fresh port. The optional demo overlay starts one additional private adapter with deterministic embeddings and a simple category response. No paid model is used. Only the exact demo origin is permitted by this overlay. Its server has no host port.

```sh
docker compose -f compose.yaml -f deploy/demo/compose.yaml up -d --no-build --pull never --wait
node scripts/showcase.mjs
```

The screenshot driver requires the project development dependencies and Chrome. It inspects the actual service, creates a synthetic account and files, exercises the browser and writes the ten screenshots to the documentation directory. It intentionally leaves the demo records available. For manual setup use `http://models.example.test:8080/v1`, `fixture-chat` and `fixture-embedding` in this optional deployment. Use a fresh arbitrary test key in the hosted-provider form. Select a real provider for production.

For approved offline build inputs, `scripts/build-images.sh --offline` rebuilds the independent images using a local web production-dependency image and a Debian 13 parser dependency image. The parser final stage copies OS/runtime directories and the CE parser only. Keep the original dependency manifests and applicable license notices when preparing such inputs.
