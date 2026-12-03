# LoreFerry CE 0.1.0-beta.2 release review

This report records the earlier Beta.2 candidate. See the [Beta.3 release](beta.3.md) and [current acceptance](beta.3-validation.md).

**Local candidate, 3 December 2026.** The GitHub account check returned 404 for the requested repository. The repository, GHCR packages and hosted release are unpublished. The previous local tag remains intact. The release workflow checks the recorded decision and the newly built images before pushing. [Security receipt](../release/security-0.1.0-beta.2.json)

## Security and redistribution

| Scope | Result on the candidate |
| --- | --- |
| Python and Node | 88 installed Python distributions, zero package/version matches in OSV. The npm production audit reported zero. Docling Slim 2.126.0 → 2.142.0, Pillow 12.3.0 → 13.0.0, pypdf 6.14.2 → 6.21.4 and Starlette 0.46.2 → 1.3.1. The converter accepts only PDF. The updated OCR resolver was exercised on a real scan. |
| Installed versions | Of 320 distinct ecosystem/package/version records, 56 matched 336 distinct advisory IDs. The previous inventory had 129 matches across 480 records. The service-by-service matrix merges CVE aliases while preserving distribution bulletins. Of 1,402 rows across both candidates, 953 closed by absence/version, 312 have a documented scope control, 110 are tracked and 27 await disposition. |
| Final image scan | Grype 0.122.1, vulnerability database built 2 December. Across five fresh images, 1,004 distinct service/artifact/version/advisory rows. 473 have a documented scope control, 472 are tracked and 59 await review (52 high, one critical, six unknown). Among those 59, Grype classified 50 as vendor wont-fix and nine as not-fixed. The two inventories overlap. |
| Runtime hardening | CPU PyTorch, hashed wheels and model downloads, digest-pinned bases and targeted distribution updates. The web filesystem omits npm, the search health check uses a fixed loopback URL and the final search filesystem omits curl. PostgreSQL reports SSL off. Its base layer contains a public example TLS key, removed from the final filesystem. |
| Secrets and assets | Five saved images yielded 19 path/rule pairs. Dependency PEM-handling code, example JWTs, documentation, the public database key and HiGHS C++ symbols account for these results. No former product identifier or literal generated deployment credential matched. Reviewed PNGs contain synthetic data. Gitleaks and the project scanner also checked source, client output and reachable history. |

The parser still ships the Debian 13 libxml2 build that Debian classifies as vulnerable to CVE-2026-6653. Debian considers this a minor issue and lists a fix on a different distribution branch. The local lxml wheel uses a separate libxml2 2.14.6. The CPython XML parser also reports Expat 2.9.0. CVE-2026-137992 remains open in Debian 13. PDF-only admission, authentication, read-only non-root workers and resource controls reduce exposure. Current call-path evidence does not establish that all untrusted PDF metadata paths avoid the affected native operations. PostgreSQL also retains native runtime matches. No unqualified public-release claim follows from the clean Python package scan. [Debian libxml2 tracker](https://security-tracker.debian.org/tracker/CVE-2026-6653) · [Debian Expat tracker](https://security-tracker.debian.org/tracker/CVE-2026-137992)

Owner-controlled source and artwork are authorized under Apache-2.0. Scoped LibreChat MIT notices remain in both adapted source trees. The external Heron model card declares Apache-2.0, TableFormer CDLA-Permissive-2.0 and RapidOCR's ONNX files have PaddleOCR attribution. MongoDB is fetched from its official distribution. OpenCV's installed third-party notice lists FFmpeg and Qt 5. The distribution of those native components, their applicable source provisions and notices must be reconciled with the precise release binaries before a GHCR push. Model weights and credentials are excluded from the source archive. [OCR model manifest](../../deploy/models.lock.json) · [Python licenses](../release/python-licenses-beta.2.tsv) · [Node licenses](../release/node-lock-licenses.tsv)

[Installed-version matrix](../release/advisory-matrix-beta.2.tsv) · [Grype matrix](../release/image-advisories-0.1.0-beta.2.tsv) · [Installed inventory](../release/installed-osv-beta.2.json) · [Image secret-rule review](../release/layer-review-beta.2.tsv)

## Clean installation and resources

Linux amd64, Ubuntu 24.04.5, i9-13980HX and 62.5 GiB RAM. A separate rootless Docker engine started with zero images and volumes. A fresh source checkout, independent credentials, local network, four volumes and a distinct loopback port were used. Docker Engine 29.8.0 and Compose 5.5.1 ran the README commands. These are single-host observations. [Installation guide](deployment.md) · [Measurement receipt](../release/cold-install-beta.2.json)

| Measurement | Observed |
| --- | ---: |
| Pull and build the five application images from public sources | 451.06 s |
| Download and SHA-256 check 11 parser artifacts, 416,184,353 bytes | 91.16 s |
| First start with images ready until five services healthy | 20.04 s |
| Empty engine through healthy services, including setup | 563 s |
| Stop and start existing containers until healthy | 20.10 s |
| Create first library after model configuration | 10 ms |
| 48-byte TXT / 1,313-byte one-page table PDF / 36,017-byte one-page scan, upload to indexed | 0.460 / 9.912 / 9.561 s |
| Five-service memory with no client requests, median of three snapshots | 533.8 MiB |
| Peak observed sum during ingestion / peak observed parser | 1,823.6 / 1,454.1 MiB |
| CPU during ingestion, median / peak, 100% represents one core | 195.16% / 229.28% |
| Images / initial named volumes / build cache, Docker-reported | 5.887 GB / 259 MB / 5.001 GB |

In a separate empty engine, timed pulls of the pinned public bases took 118.72 s for Node, 125.96 s for Python, 155.92 s for MongoDB, 133.98 s for Meilisearch and 76.18 s for pgvector. Pulls overlapped and should not be summed.

The initial image stage includes downloads, installation, compilation and extraction. Model inference was a separate test-only process, excluded from application resource totals. Docker stats sampled approximately every two seconds. Shorter peaks may be higher. All three documents remained indexed after restart.

## Retrieval, evidence and MCP

Six synthetic documents and seven questions were tested with real CPU inference, using multilingual MiniLM-L12-v2 (384 dimensions) and Qwen3-4B-Instruct-2507 for routing. All documents indexed. Six questions have known sources. All six recovered the expected source within the first two hits. The storage synonym ranked its source first, the cross-document question recovered storage and transport at ranks one and two, and English-to-Chinese reimbursement ranked first. The Chinese-to-English storage question ranked the source second. The table question returned the scan at rank one and the digital table at rank two, both on page one. The first snippet showed the annual value 35. The second also showed the daily value 75. [Queries, returned text, scores and timings](../release/real-rag-beta.2.json)

The unrelated astronomy question returned six unrelated candidate passages. A retrieval score is not a calibrated probability or a guarantee that the corpus answers the question. End-to-end single-query latency ranged from 14.51 to 16.44 s, median 15.19 s for seven sequential requests. The smaller Qwen2.5-0.5B-Instruct model passed connection testing and ingestion but produced invalid routing output on all seven queries. [Smaller model run](../release/real-rag-small-beta.2.json) · [Reproduction instructions](real-model-test.md)

The HTTP client negotiated protocol 2025-03-26 and discovered search, list_sources and fetch_evidence. Codex CLI 0.167.0-alpha.3.2 called all three tools, listed six sources and opened evidence from page one of the scan. An invalid token received HTTP 401. An authorized owner found a populated second library's source. The restricted token returned zero hits for that library and received a tool error when reading its evidence ID. Cherry Studio previously passed discovery only. Claude Code and WorkBuddy remain untested. [Client matrix](mcp-integration.md)

[![Actual CPU-model evidence view](../assets/screenshots/12-beta2-evidence.png)](../assets/screenshots/12-beta2-evidence.png)

[OCR result](../assets/screenshots/11-beta2-ocr.png) · [Ten original product views](../../README.md#product-showcase)

## Regression and remaining gates

Both TypeScript checks and the production client build passed. Unit run 143 passed, six skipped. Full integration run 228 passed, one browser test skipped in that invocation. The separate browser run passed. Python parser suite 51 passed. The fresh application and database passed restart and persistence checks. Hosted GitHub Actions, anonymous GHCR pulls and installation from a public release remain untested. Clearing the remaining native security and redistribution items precedes repository creation, tagging, publication and independent public pull verification. [Roadmap](../../ROADMAP.md)
