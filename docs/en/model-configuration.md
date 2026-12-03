# Model connections

A connection stores its protocol, base URL, encrypted credential and typed model catalogue. LoreFerry supports OpenAI-compatible chat and embeddings, Qwen, Zhipu and Ollama adapters. Beta.4 also tested two hosted commercial models with synthetic documents.

## Recommended configuration for users in China

Create two **OpenAI-compatible** connections in **Models**, each with its own API key. The advanced model settings let you choose the default chat and embedding models independently.

| Role | Model ID | Base URL | Dimensions |
| --- | --- | --- | --- |
| Chat, category routing and evidence verification | `deepseek-flash` | `https://api.deepseek.com` | — |
| Document and query embeddings | `embedding-3` | `https://open.bigmodel.cn/api/paas/v4` | `1024` |

Add each model manually if the provider catalogue does not list it. Test both connections, select each model for its role and save. Create a new library for this embedding model or reindex an existing library before using the new vector space. You can choose any other supported model provider for either role. [DeepSeek API](https://api-docs.deepseek.com/) · [Zhipu Embedding-3](https://docs.bigmodel.cn/cn/guide/models/embedding/embedding-3)

Beta.4 measured a **2.75-second median** from local HTTP request to response on an Ubuntu 24.04.5 LTS host with an i9-13980HX. The hosted models processed 13 questions over six synthetic documents. All nine positive cases found an expected source and all four negative cases returned no evidence. Network and provider load can affect these results. The product uses the provider’s default thinking mode. [Beta.4 test scope and per-query results](../release/p9-final-validation.md)

Enter the provider's exact model IDs. For hosted services a standard API key is required. In the main workspace saving a connection selects its chat and embedding IDs as defaults. The extended model settings support independent providers for these roles and catalogue discovery. A manual entry records manual provenance. Discovery failure alone does not invalidate an endpoint or model.

**Test** issues a request and reports success or failure. A custom base URL must use HTTP or HTTPS without embedded credentials, query parameters or fragments. Private network destinations are disabled by default. The optional demo uses deterministic vectors and category selections. Live Ollama inference remains unverified.

Indexing can send document passages to the embedding service. Retrieval can send queries, category descriptions and authorized candidate passages to the configured models. Chat can also send selected evidence. Your provider accounts determine API costs and data retention.
