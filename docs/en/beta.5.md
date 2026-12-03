# LoreFerry Community Edition 0.1.0-beta.5

This source beta is a maintenance release. A completed, malformed category routing response is retried once within the original deadline. If the answer still fails validation, retrieval can continue on authorized unclassified documents and still verifies evidence. An invalid category selection is rejected. Model providers remain configurable.

## Install from source on Linux amd64

```sh
git clone --branch v0.1.0-beta.5 https://github.com/085410/loreferry.git
cd loreferry
./scripts/install.sh --build
```

Open **http://127.0.0.1:4280**. The installer builds local images and verifies model downloads. Public GHCR images are pending distribution review. [Docker guide](https://github.com/085410/loreferry/blob/v0.1.0-beta.5/docs/en/deployment.md)

Beta.4 measured a 2.75-second median with DeepSeek Flash and Zhipu Embedding-3 at 1024 dimensions on a single Ubuntu host, across 13 questions and six synthetic documents. This is a Beta.4 result. [Model setup](https://github.com/085410/loreferry/blob/v0.1.0-beta.5/docs/en/model-configuration.md) · [Beta.4 measurements](https://github.com/085410/loreferry/blob/v0.1.0-beta.4/docs/release/p9-final-validation.md)

[中文发布说明](https://github.com/085410/loreferry/blob/v0.1.0-beta.5/docs/zh-CN/beta.5.md) · [Validation and distribution review](https://github.com/085410/loreferry/blob/v0.1.0-beta.5/docs/release/freeze-beta5.md) · [MCP compatibility](https://github.com/085410/loreferry/blob/v0.1.0-beta.5/docs/en/p9-mcp-validation.md) · [Security policy](https://github.com/085410/loreferry/blob/v0.1.0-beta.5/SECURITY.md)
