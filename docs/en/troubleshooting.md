# Troubleshooting

| Symptom | Check |
| --- | --- |
| Web does not become healthy | Run `docker compose ps`, then inspect the failing service with `docker compose logs --tail 100 SERVICE`. Parser health includes model and vector readiness. |
| Parser reports missing models | Check the mounted directory, read permissions, pinned Docling version and RapidOCR artifacts. Prepare the model cache before starting the stack. |
| A model catalog is empty | Discovery can fail independently of inference. Enter the model ID supplied by the provider, retain its manual provenance and test a real request. |
| Local inference is blocked | Private provider addresses are denied by default. Container localhost belongs to that container. Only a trusted deployment should enable private provider access. |
| Upload stays queued or fails | Check format, size, free disk, worker health and memory pressure. A high-pressure worker can postpone admission. Inspect per-file status in the library. |
| Few search results | Verify Indexed status, selected knowledge bases, model availability, category examples and token scope. A category route can narrow retrieval. |
| MCP returns 401 or 403 | Check token revocation, the Bearer header, exact configured origin and reverse proxy Host. Use the endpoint ending in /mcp. |
| No highlight on a PDF | Inspect its page and original text. A usable page can lack reliable coordinates. |
