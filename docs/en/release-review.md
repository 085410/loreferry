# Publication review · 0.1.0-beta.1

Historical review of the first local candidate. [Current release review](release-notes.md)

**Candidate status.** LoreFerry CE 0.1.0-beta.1 is available for local evaluation. No GitHub repository, hosted Release or GHCR image has been published. The requested repository name is `loreferry`.

## Source rights and provenance

The owner authorized Apache-2.0 distribution of owner-controlled source, changes and artwork on 2026-12-02. The root LICENSE contains the full license. Two scoped LibreChat MIT notices and attribution comments remain. Other components and weights retain their respective terms. The input manifest identifies 98 source files by pre-adaptation hash. Original history, credentials, user documents and model weights are excluded from the repository. [License](../../LICENSE) · [Notice](../../NOTICE) · [Input inventory](../release/source-inventory.tsv)

The installed Docling Heron and Heron ONNX model cards declare Apache-2.0. The Docling TableFormer card declares CDLA-Permissive-2.0. The three installed RapidOCR ONNX files match the upstream SHA-256 values individually. RapidAI attributes these weights to Baidu and the PaddleOCR rights holders and identifies Apache-2.0 as their license. The external model cache is a separate deployment input. [Hashes](../release/ocr-files.tsv) · [RapidOCR model notice](https://github.com/RapidAI/RapidOCR/blob/main/python/MODEL_LICENSES.md) · [TableFormer model card](https://huggingface.co/docling-project/docling-models)

## Dependency review

The production npm audit initially flagged four high-severity packages and one moderate-severity package. The release lock and the installed web image now contain MCP SDK 1.32.2, Multer 2.5.0, Undici 7.30.3, Zod 4.6.7 and Hono Node adapter 2.1.11. A fresh installation and production audit returned **zero reported vulnerabilities** on 2026-12-02. The lock contains 442 package entries, including optional platform variants. All resolved tarball URLs use the public npm registry. [Node package inventory](../release/node-lock-licenses.tsv)

The five-service installed runtime was also checked against OSV by ecosystem, package and version. Of 480 distinct records, 129 matched one or more advisories. These included 22 of 223 Python distributions, 58 of 140 Debian source package versions, 38 of 86 Ubuntu source package versions and 11 of 31 Alpine source package versions. Matches include the PDF and OCR processing stack. Review the affected operations, apply vendor fixes and retest before public deployment. Counts include advisories for configurations outside this application's input paths and may include aliases. OSV coverage depends on its ecosystem data sources. [Package-level matches](../release/runtime-advisories.tsv) · [Python inventory](../release/python-runtime-licenses.tsv) · [OSV batch lookup](https://google.github.io/osv.dev/post-v1-querybatch/)

## Source and image controls

Source, assets, build output and reachable Git history are checked by the release scanner. It also reads the configs and individual layers of a Docker save archive. Matching filenames and pattern types can be reviewed without printing key values. Gitleaks was unavailable. The five-image scan found 36 path/rule pairs, with zero former identifiers or literal deployment secrets. Other rules flagged credential-shaped examples and key-format markers in upstream dependencies, plus a packaged TLS example key in PostgreSQL. The running PostgreSQL server reported SSL off. Never select that sample key for TLS. Review the image findings and third-party license obligations before distributing binaries. [Scanner](../../scripts/release-audit.py) · [Runtime audit](../../scripts/audit-runtime.py)

The web image was built from its public Alpine base and a clean npm install. The prepared parser image has a clean final stage, with the private application tree excluded. The parser validates private-route credentials before consuming a request body and checks each chunk against the remaining size budget. Infrastructure services are reachable only on the private Compose network in normal operation. No external distribution or public exposure occurred during acceptance.

## Repository and registry

The connected GitHub account was reachable. The requested new repository was not visible in the account when checked. GitHub CLI was unavailable. The repository and its release remain unpublished while the runtime security review is open. The image workflow requires explicit release approval.

**Repository description**

A lightweight, business-friendly AI knowledge base with document retrieval, evidence tracking, OCR, and MCP integration.

**Topics**

rag, knowledge-base, mcp, document-retrieval, ai-agents, ocr, pdf, self-hosted, docker, semantic-search, open-source
