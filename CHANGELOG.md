# Changelog

## 0.1.0-beta.5 · 2026-12-03

Retries malformed routing JSON once. If the response still cannot be used, retrieval can continue on authorized unclassified documents with evidence verification. Invalid category selections fail closed. The runtime, OpenAPI and MCP report the packaged release version. Adds the verified hosted model setup and clarifies the binary distribution review. [Beta.5 notes](docs/en/beta.5.md)

## 0.1.0-beta.4 · 2026-12-03

Adds a Docker installer for source builds and digest-locked prebuilt images, with verified OCR model downloads and health checks. Adds real-model comparisons, client acceptance notes and digest-bound SBOM and license review tooling. The source beta builds the images locally. [P9 evidence](docs/release/p9-handoff.md)

## 0.1.0-beta.3 · 2026-12-03

Adds evidence sufficiency checks for UI and MCP retrieval, a verified headless OpenCV build, and an internal parser/database network. The parser builds Psycopg against distro libpq. [Beta.3 notes](docs/en/beta.3.md)

## 0.1.0-beta.2 · 2026-12-03

Local release candidate. Builds a CPU-only PDF and OCR service from hash-locked public wheels and model revisions. Applies targeted distribution patches and removes unused runtime tools. Includes empty-engine installation measurements, real bilingual retrieval, scoped MCP tests and an advisory disposition matrix. Public publication is withheld pending the native runtime review. [Acceptance and release decision](docs/en/release-notes.md)

## 0.1.0-beta.1 · 2026-12-02

Local candidate for the first Community Edition. Adds an English and Simplified Chinese workspace, document status and extracted-text views, source-page inspection, scoped MCP connections and an independent Compose stack. Includes editable architecture diagrams, genuine screenshots and a synthetic PDF benchmark.

The [release notes](docs/en/release-notes.md) describe validation, installation prerequisites and outstanding publication gates.
