# LoreFerry product demo

## Product copy

**Less configuration. More knowledge.** LoreFerry Community Edition is a self-hosted knowledge base for teams and researchers. Create a library, upload your documents and search using everyday language. Inspect the original passage or PDF page, including text extracted from supported scans and tables. A scoped, read-only MCP token gives an AI client access to selected documents. Use your own compatible model provider.

The public beta installs with a local Docker build from the tagged source. The demo data is synthetic. Client claims follow the MCP test matrix. [Public releases](https://github.com/085410/loreferry/releases) · [Docker deployment](deployment.md) · [MCP test matrix](p9-mcp-validation.md)

For hosted retrieval, Beta.4 measured a 2.75-second median with DeepSeek Flash and Zhipu Embedding-3 (1024 dimensions) on one Ubuntu host, across 13 questions and six synthetic documents. [Setup and test conditions](model-configuration.md)

## Screenshot set

| Scene | Actual browser capture |
| --- | --- |
| Product home | [Workspace overview](../assets/screenshots/p9/01-home-real.png) |
| Knowledge base | [Field operations handbook](../assets/screenshots/p9/02-library-real.png) |
| Upload and processing | [Indexed originals](../assets/screenshots/p9/03-indexed-real.png) |
| Scanned PDF | [Source and recognized text](../assets/screenshots/p9/04-ocr-real.png) |
| Retrieval and table | [Hybrid retrieval, table and PDF page](../assets/screenshots/p9/05-table-evidence-real.png) |
| Unrelated question | [No supporting evidence](../assets/screenshots/p9/06-no-evidence-real.png) |
| Agent configuration | [MCP server and scoped access](../assets/screenshots/p9/07-mcp-real.png) |

## 60-second cut

| Time | On screen | Voiceover |
| --- | --- | --- |
| 00:00–00:06 | Open the real Overview. | “Turn the documents you already have into a searchable knowledge base.” |
| 00:06–00:16 | Create Field operations handbook and select the sample PDFs. Cut from upload to the observed indexed state, labeled “after indexing”. | “Name a library and upload your documents.” |
| 00:16–00:27 | Scroll through the scanned page and OCR text. | “Search the text inside this scanned PDF.” |
| 00:27–00:43 | Ask for the PM2.5 daily and annual values. Cut through the real model wait and open page 1. Point to the synthetic values 75 and 35. | “Open the source page and check the original table.” |
| 00:43–00:54 | Show the Codex MCP search and the returned evidence filename. Keep the bearer token out of frame. | “Give a supported agent read-only access to the library you select.” |
| 00:54–01:00 | End on the product name and repository link. | “LoreFerry. Less configuration. More knowledge.” |

## Three-minute cut

| Time | On screen | Voiceover |
| --- | --- | --- |
| 00:00–00:24 | Overview, then show first-time registration and model settings with all key fields hidden. | “Install LoreFerry and connect your chat and embedding models.” |
| 00:24–00:50 | Create a library, upload the original PDF, table PDF, scan, Markdown and TXT. Show the actual change to indexed. | “Keep these files together so your team can search across them.” |
| 00:50–01:15 | Open extracted scan text and page 1. | “This image-only test page becomes searchable through OCR.” |
| 01:15–01:55 | Ask the table question and open the highlighted table. Show the original filename and page and briefly run an unrelated question. | “Check the exact source. When the documents don’t support the question, the result says so.” |
| 01:55–02:35 | Create a read-only token scoped to one library with the secret hidden. Show the preconfigured Codex client calling search and opening evidence. | “Choose what the agent can read, and trace its result to your document.” |
| 02:35–03:00 | Show the released Docker build guide, package status and GitHub link. | “Run it with Docker on Linux amd64. Start with the released setup guide.” |

Add a slate stating “synthetic documents, local CPU models.” Label any cut across a model wait or an indexing delay. Do not use the timing visible in one screenshot as a product-wide performance claim.
