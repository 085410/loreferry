# LoreFerry Community Edition 0.1.0-beta.3

LoreFerry is a lightweight knowledge base for document retrieval, source evidence and MCP access. This Beta targets Linux on x86-64.

## What's new

- Search checks whether the retrieved passages support the question. Retrieval and MCP report when there is insufficient evidence. The existing MCP tool names and inputs are compatible.
- The parser builds one headless OpenCV module from verified source. The build excludes OpenCV's Qt and FFmpeg dependencies.
- The PostgreSQL adapter builds against the Debian libpq package. The default deployment confines the parser and PostgreSQL to an internal Compose network.
- See the Beta.3 security and performance report for the tested models, actual latency and outstanding container-image obligations.

## Quick start

```sh
git clone --branch v0.1.0-beta.3 https://github.com/085410/loreferry.git
cd loreferry
./scripts/init-env.sh
./scripts/build-images.sh
./scripts/prepare-models.sh
./scripts/start.sh
docker compose ps
```

Open **http://127.0.0.1:4280**. Create an account, set up a chat and embedding model, and upload a document to your first library. Use a trusted model provider. The chat model receives passages from the authorized retrieval scope when it checks evidence.

## Beta limits

The initial build needs Docker Engine, Compose v2, disk for the build cache, and Internet access to public package and model registries. The supported input formats are PDF, DOCX, Markdown and TXT. Keep the default loopback binding unless you operate an authenticated TLS reverse proxy and have reviewed your deployment settings.

The Beta container images are built locally using the tagged recipe. GHCR publication remains on hold for corresponding native sources, license notices and final image verification. [Deployment](deployment.md) · [Security review](beta.3-validation.md) · [Changelog](../../CHANGELOG.md)
