# Deploy LoreFerry CE

This Beta targets Linux x86-64. Acceptance used Docker Engine 29.8.0 and Compose 5.5.1. The installer runs model preparation in Docker, so the host only needs Docker and the standard Linux shell tools. Minimum hardware and ARM64 remain unverified.

## One-command installation

The public beta uses a source build. GHCR image distribution remains under review. [Recommended hosted model setup](model-configuration.md)

From the checkout containing `compose.yaml`, select an unused loopback port. The default is 4280. Build locally using Docker:

```sh
./scripts/install.sh --build
```

The prebuilt path uses a release-specific `deploy/images-linux-amd64.lock` with SHA-256 manifest digests. When that file is shipped with an approved release, run `./scripts/install.sh` from the matching checkout. This checkout has no approved public image lock. Operators with their own reviewed registry may use `./scripts/install.sh --images /absolute/path/to/image.lock`. Each non-comment row contains the service name (`web`, `parser`, `postgres` or `search`), whitespace and a fully qualified `repository@sha256:…`. Compose pulls MongoDB directly from the pinned upstream image in `compose.yaml`.

The installer checks Linux amd64, Compose and the selected port, creates credentials only on first use, verifies every downloaded OCR model and waits for the five services to become healthy. The download runs in a temporary container with outbound HTTPS. The running parser stays on its private network. If you use a proxy, select a proxy address reachable from Docker during the model download.

Add `status`, `stop`, `restart` or `down` after the same mode options used for installation. For example, `./scripts/install.sh --build restart` checks health using the local images and saved data. The `down` command removes containers and networks and retains data volumes and models. Set `LOREFERRY_HTTP_PORT` and `LOREFERRY_PUBLIC_URL` together for another local port. Keep the same `COMPOSE_PROJECT_NAME` and private `.env` across upgrades.

For an upgrade, [make a cold backup](backup-restore.md) using the current Compose project, check out the chosen version and run its installer using the same Compose project and `.env`. Use the new version’s image lock when using images. A rollback should use the matching backup and images in a fresh project. See [backup and restore](backup-restore.md) for commands.

## Manual source installation

From the checkout containing `compose.yaml`, run these commands. Reserve a free loopback port for the web UI. The default is 4280.

```sh
./scripts/init-env.sh
./scripts/build-images.sh
./scripts/prepare-models.sh
./scripts/start.sh
docker compose ps
```

Visit **http://127.0.0.1:4280** to create an account. Configure chat and embedding models, test the connection and create a library. Database credentials are generated locally in a private .env file. Use `docker compose logs --tail 100 web parser` for diagnostics.

The build downloads official digest-pinned bases, signed distribution packages, integrity-checked npm packages and hash-locked Python wheels including CPU PyTorch. The preparation script downloads the fixed revisions named in the model manifest, verifies SHA-256 and mounts the resulting directory read-only. Normal parsing uses this local directory. Keep it readable by UID 65534. The build requires Internet access. If your configured HTTP proxy listens on host loopback, set `LOREFERRY_BUILD_NETWORK=host` in your shell before building on Linux. Reserve separate ports and use a unique `COMPOSE_PROJECT_NAME` for multiple installations. [Model manifest](../../deploy/models.lock.json)

For later starts on the same machine, run `./scripts/start.sh`. Close registration with `REGISTRATION_ENABLED=false` after provisioning if needed. See the release evidence for cold and warm timings. [Acceptance](release-notes.md)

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
