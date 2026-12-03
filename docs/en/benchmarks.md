# Local performance measurements · 0.1.0-beta.1

[Current CPU-model and cold-install measurements](release-notes.md)

Measured on 2026-12-02 on an Intel Core i9-13980HX, 62 GiB host RAM, Ubuntu 24.04.5, x86-64, Docker Engine 29.8.0 and Compose 5.5.1. The parser had a two-CPU quota, a 4 GiB memory limit and one Docling worker. The web service had two CPUs and a 1.5 GiB limit. Other applications shared the host. These single-document measurements use synthetic inputs and a local deterministic model adapter. They do not measure a commercial provider, accuracy or sustained throughput.

| One-page sample | Bytes | Parser | OCR | Separate parse, ms | Upload to searchable, ms | Observed publish phase, ms | Server search, ms |
| --- | ---: | --- | --- | ---: | ---: | ---: | ---: |
| Native single-column PDF | 782 | PDF.js | No | 155 | 316 | 253 | 12 |
| Native table PDF | 1,313 | Docling | No | 3,245 | 3,631 | 225 | 13 |
| Scanned table PDF | 36,017 | Docling | Yes | 9,053 | 8,393 | 237 | 16 |

Parsing and uploading were separate runs. Upload-to-ready includes scheduling, parsing, embeddings and publication. The publish interval starts at the first sampled **indexing** status and ends at the first sampled **ready** status (15 ms poll delay plus HTTP overhead). Standalone conversion can include worker startup and cache effects. A separate warm-converter run of the scanned page took 7,947 ms, including **5,716 ms in Docling's OCR stage** and 1,386 ms in the table stage.

A fresh empty Compose project with cached images and prepared models reached five healthy services in 21 seconds. After restart, one idle Docker working-set sample was 640.0 MiB total (web 116.8, parser 388.4, MongoDB 91.28, PostgreSQL 17.58, search 25.93 MiB). Snapshot CPU readings ranged from 0.02% to 7.17% per service. For a separate three-document run, total cgroup memory.current across the five services ranged from 2.15 GiB before the run to a sampled peak of 2.56 GiB, including file cache; sampled every 100 ms. These measurements use different accounting methods.

The five installed image sizes sum to 14.23 GB (decimal, uncompressed, shared layers can overlap). Model files occupied 700 MiB. The workflow is designed to need few decisions; the OCR runtime has a substantial storage footprint. Minimum hardware, low-memory operation and ARM64 remain unmeasured.

## Repeat

Use a disposable local account with both model defaults configured. Start the isolated development ports and set BENCH_EMAIL, BENCH_PASSWORD and INTERNAL_TOKEN in the environment. Run `node --env-file=.env scripts/benchmark.mjs`. It creates a uniquely named library, links search to each uploaded file and deletes its own library at the end. The synthetic PDF generators are in `test/support/pdfFixtures.ts`.

For isolated stage timing, run `scripts/profile-ocr.py` inside the parser runtime with the same thread limits, a mounted scan, the read-only model cache and `PYTHONPATH=/srv/loreferry`. Pass the PDF path as its argument. The script reports converter and stage times separately from model initialization.
