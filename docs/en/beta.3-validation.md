# Beta.3 acceptance and security

## Search quality and performance

The evaluation used synthetic warehouse, expenses and air monitoring files on an Ubuntu 24.04.5 host with a Core i9-13980HX, 62.5 GiB of RAM and Docker Engine 29.8.0. The model container ran Qwen3-4B-Instruct-2507 and paraphrase-multilingual-MiniLM-L12-v2 on CPU. The provider used real model weights. The 13 HTTP measurements include one warm repeat. Test activity on the host included builds and regression suites. [Full responses and samples](../release/p8-real-model.json)

- Eight distinct positive questions retrieved a requested source. The ninth positive measurement repeated the first question. Both sources in the cross-document question were returned. One air-sampling question also returned a PDF that was outside its expected source list.
- All four unsupported questions returned no evidence, including unrelated content, a missing fact and two superficially similar questions. MCP returned a successful response with insufficient evidence for the unrelated question.
- Protocol acceptance discovered three MCP tools, fetched evidence at page 1 of the real table fixture, rejected an invalid token and prevented the token from searching or reading a second populated library.

| Stage | Median over 13 requests |
| --- | ---: |
| End-to-end HTTP | 16,604 ms |
| Model-client wait, aggregated per request | 16,587 ms |
| Category routing model request | 9,961 ms |
| Evidence support model request | 7,041 ms |
| Embedding request | 13 ms |
| Full-text search | 6 ms |
| Vector index query | 4 ms |
| Rank fusion, local clock resolution | <1 ms |
| Evidence lookup, selection and scope checks before verification | 4 ms |
| End-to-end less measured model request wall time, per request | 23 ms |

The model-client figures include service and transport wait. Full-text and semantic search overlap. Stage medians do not add up to the total. Cold search initializes model state before the first query in this harness. The first measured query took 15.46 s and its repeat took 14.94 s. Beta.2 measured 15.19 s on its earlier seven-question run. The larger Beta.3 test has different samples and host load. The model relevance step adds work and this test does not establish a speed-up.

## Runtime security

The 59 previously unresolved Grype artifact matches represent 21 unique advisory IDs. The OpenCV rebuild removed 16 parser package-level matches. For the affected libstdc++ allocator operation, the actual Linux amd64 libraries use POSIX allocation. PDF input is bounded and processed by non-root workers in a read-only container, with an internal Compose network. DOCX is handled by Mammoth in the web service. The raw PDF metadata path, PDFium XFA stub and package-specific XML backends are documented in the disposition matrix. PostgreSQL's remaining critical package match concerns XML parsing and has no user SQL or XML route in the default deployment. PostgreSQL reports SSL off and the sample TLS key is absent from its final filesystem. [Advisory disposition](../release/p8-native-disposition.tsv) · [GCC fix explanation](https://github.com/gcc-mirror/gcc/commit/200183d4ab5d57575f3dfebc6af3baf649910b9e) · [Debian libxml2 tracker](https://security-tracker.debian.org/tracker/CVE-2026-6653)

The parser image and its wheels retain dependencies outside the active PDF/OCR operations. Public image distribution requires the corresponding-source and copyright bundle for the actual published digests. [Third-party review](beta.3-third-party.md)
