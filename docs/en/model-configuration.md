# Model connections

A connection stores its protocol, base URL, encrypted credential and typed model catalogue. OpenAI-compatible chat/completions and embeddings, Qwen, Zhipu and Ollama adapters are present. Adapter tests use controlled endpoints. Commercial keys and live vendor quotas were not exercised during this release run.

Enter the provider's exact model IDs. For hosted services a standard API key is required. In the main workspace saving a connection selects its chat and embedding IDs as defaults. The extended model settings support independent providers for these roles and catalogue discovery. A manual entry records manual provenance. Discovery failure alone does not invalidate an endpoint or model.

**Test** issues a request and reports success or failure. A custom base URL must use HTTP or HTTPS without embedded credentials, query parameters or fragments. Private network destinations are disabled by default. The tested offline demo adapter uses deterministic vectors and category selections, with no general-purpose language model. Live Ollama inference remains unverified.

Indexing can send document passages to the embedding service. Retrieval can send query text and category descriptions to the configured models. Chat can additionally send selected evidence. The operator controls vendors and costs. Changing the embedding space requires explicit reindexing. There is no separate neural reranker in this release.

Beta.3 sends the query and authorized evidence candidates to the configured chat model for relevance checking. Choose a trusted provider and account for its retention policy when uploading documents.
