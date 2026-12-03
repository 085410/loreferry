<div align="center">
<picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo/wordmark-dark.svg"><img width="300" alt="LoreFerry" src="docs/assets/logo/wordmark-light.svg"></picture>

# LoreFerry Community Edition

**Less configuration. More knowledge.**

A lightweight, business-friendly knowledge base for AI agents.

[English](README.md) · [简体中文](README.zh-CN.md)

<img alt="Apache License 2.0" src="https://img.shields.io/badge/license-Apache_2.0-0D9488"> <img alt="Docker Compose" src="https://img.shields.io/badge/Docker-Compose-0D9488"> <img alt="Beta 0.1.0-beta.5" src="https://img.shields.io/badge/beta-0.1.0--beta.5-334155"> <img alt="MCP Streamable HTTP" src="https://img.shields.io/badge/MCP-Streamable_HTTP-0D9488">

</div>

[![Live workspace overview](docs/assets/screenshots/02-dashboard.png)](docs/assets/screenshots/02-dashboard.png)

**Beta.5 installs from source.** Docker builds the images locally. The public GHCR images and their prebuilt install path are pending the binary distribution review. [Release notes](docs/en/beta.5.md)

## Quick start

On Linux x86-64 with Docker Engine and Compose, run the source-build installer from the release checkout. It builds four images, pulls MongoDB and verifies the pinned OCR model files.

```sh
git clone --branch v0.1.0-beta.5 https://github.com/085410/loreferry.git
cd loreferry
./scripts/install.sh --build
```

Open **http://127.0.0.1:4280**. Create an account, connect chat and embedding models, create a library and upload a file. Search and open the original evidence. See the [Docker guide](docs/en/deployment.md) for logs, ports, updates and backups.

## Why LoreFerry?

A field researcher can upload a scanned measurement sheet, ask for a value and compare the hit with the original page. A colleague can retrieve the same kind of evidence through an authorized AI client. The main workflow asks for a library name and source documents. Parsing, chunking and ranking follow defaults.

| Start with a library | Check the source | Connect an agent |
| --- | --- | --- |
| Upload documents and follow their indexing status. Configure models once. | Inspect the source passage, filename, revision and available page location. | Issue a read-only token and choose the knowledge base it can search. |

## Product showcase

Captured on Beta.2 in Chrome at 1440 × 960 with synthetic field records. Documents, OCR, indexes, source pages and MCP calls are real. Model requests use a labeled deterministic demo adapter. Select a thumbnail to inspect the full screenshot.

<table>
<tr>
<td width="33%"><a href="docs/assets/screenshots/01-login.png"><img src="docs/assets/screenshots/01-login.png" alt="Account setup"></a><br>Account setup</td>
<td width="33%"><a href="docs/assets/screenshots/02-dashboard.png"><img src="docs/assets/screenshots/02-dashboard.png" alt="Overview"></a><br>Overview</td>
<td width="33%"><a href="docs/assets/screenshots/03-knowledge-bases.png"><img src="docs/assets/screenshots/03-knowledge-bases.png" alt="Knowledge bases"></a><br>Knowledge bases</td>
</tr>
<tr>
<td width="33%"><a href="docs/assets/screenshots/04-document-management.png"><img src="docs/assets/screenshots/04-document-management.png" alt="Documents & categories"></a><br>Documents & categories</td>
<td width="33%"><a href="docs/assets/screenshots/05-document-ingestion.png"><img src="docs/assets/screenshots/05-document-ingestion.png" alt="Upload & indexing"></a><br>Upload & indexing</td>
<td width="33%"><a href="docs/assets/screenshots/06-pdf-ocr.png"><img src="docs/assets/screenshots/06-pdf-ocr.png" alt="OCR output"></a><br>OCR output</td>
</tr>
<tr>
<td width="33%"><a href="docs/assets/screenshots/07-retrieval.png"><img src="docs/assets/screenshots/07-retrieval.png" alt="Retrieval"></a><br>Retrieval</td>
<td width="33%"><a href="docs/assets/screenshots/08-evidence-tracking.png"><img src="docs/assets/screenshots/08-evidence-tracking.png" alt="Source evidence"></a><br>Source evidence</td>
<td width="33%"><a href="docs/assets/screenshots/09-mcp-management.png"><img src="docs/assets/screenshots/09-mcp-management.png" alt="MCP access"></a><br>MCP access</td>
</tr>
</table>

## Supported file formats

| Format | Upload | Text | OCR | Tables | Evidence location and limits |
| --- | --- | --- | --- | --- | --- |
| 📄 Native PDF | Yes | Yes | Selective on complex input | Docling on structural path | Physical page, original-page preview, boxes when reliable. Simple text path preserves paragraphs. |
| 📑 Scanned PDF | Yes | Recognized text | RapidOCR | Docling + TableFormer | Page and available provenance. Clear synthetic scan tested. Check numbers against the original. |
| 📝 DOCX | Yes | Mammoth | — | Basic table rows | Heading, section and original text. Physical pages and merged-cell semantics are unavailable. |
| 📘 Markdown (.md, .markdown) | Yes | Yes | — | GFM pipe tables | Heading, section and source passage. No physical pages. |
| 📃 TXT | Yes | Yes | — | — | Original passage. Text has no physical page map. |
| DOC, XLS/XLSX, PPT/PPTX, CSV, HTML, PNG, JPEG/JPG | Rejected | — | — | — | Not upload formats in this version. The DOCX converter's internal HTML representation does not enable HTML upload. |

Upload limit is 15 MiB per file. Password-protected and over-limit PDFs can fail. Complex PDFs require the private structure service. A successful upload acknowledges receipt. Indexed status confirms publication of the revision.

## Evidence tracking

The result carries the published revision, the original chunk or table, and a signed evidence ID. The source viewer checks ownership and revision again. Available PDF geometry can highlight a passage. DOCX and Markdown use source text and headings.

[![Source evidence](docs/assets/screenshots/12-beta2-evidence.png)](docs/assets/screenshots/12-beta2-evidence.png)

## System architecture

React and Express serve the workspace and API. MongoDB records account ownership and revisions. Meilisearch and pgvector serve lexical and semantic recall.

![System architecture](docs/assets/architecture/system-architecture.svg)

## RAG pipeline

Docling or a native parser produces blocks and tables. Keywords and model-specific embeddings are indexed separately. Scope filtering, category routing and reciprocal rank fusion yield source-backed results.

![RAG pipeline](docs/assets/architecture/rag-pipeline.svg)

## Optimized PDF and OCR processing pipeline

PDF.js assesses page quality across the document. Simple digital files take the native text path. A complex document goes to a reusable Docling worker, which retains native text, applies third-party RapidOCR where needed and extracts table structure. LoreFerry implements routing, scheduling, caching, revision publication and evidence linkage.

![Optimized PDF and OCR processing pipeline](docs/assets/architecture/ocr-pipeline.svg)

## From hit to source

A signed identifier is bound to owner, source and revision. The browser can request a single page and independently retrieve the original file.

![From hit to source](docs/assets/architecture/evidence-tracking.svg)

## MCP integration

Share knowledge through three scoped tools. Codex CLI completed connection, discovery, search and evidence reading. Claude Code and Cherry Studio passed parts of their workflows. WorkBuddy awaits a supported test environment. [Client compatibility](docs/en/p9-mcp-validation.md)

![MCP integration](docs/assets/architecture/mcp-architecture.svg)

[![MCP](docs/assets/screenshots/09-mcp-management.png)](docs/assets/screenshots/09-mcp-management.png)

## Models and privacy

Bring a provider URL, API key and model IDs. Adapters cover OpenAI-compatible endpoints, Qwen, Zhipu and Ollama. The operator pays the provider. Queries, document passages or selected evidence can leave the host according to model configuration. [Model settings](docs/en/model-configuration.md) · [Screenshot](docs/assets/screenshots/10-model-settings.png)

## Measured on one host

Beta.4 measured a **2.75-second median** for DeepSeek Flash with Zhipu Embedding-3 at 1024 dimensions. The run used 13 questions over six synthetic documents on one Ubuntu 24.04.5 LTS host. All nine positive cases found an expected source and four negative cases returned no evidence. [Model setup](docs/en/model-configuration.md) · [Beta.4 validation](docs/release/p9-final-validation.md)

## Documentation and community

- [First library and search](docs/en/knowledge-base.md)
- [Configuration reference](docs/en/configuration.md)
- [Back up and restore](docs/en/backup-restore.md)
- [Connect a client](docs/en/mcp-integration.md)
- [Real-model screenshots, product copy and video scripts](docs/en/product-demo.md)
- [Troubleshooting](docs/en/troubleshooting.md)
- [Candidate release notes](docs/en/release-notes.md)
- [Acceptance results](docs/release/acceptance.json)

[Roadmap](ROADMAP.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [License](LICENSE) · [Acknowledgements](NOTICE)
