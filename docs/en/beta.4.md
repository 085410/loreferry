# LoreFerry Community Edition 0.1.0-beta.4

This source beta adds a Docker installer for Linux amd64 and a repeatable review process for container artifacts. It preserves the default library workflow, PDF parsing and OCR, original source evidence, and the three scoped MCP tools.

## Install from source

```sh
git clone --branch v0.1.0-beta.4 https://github.com/085410/loreferry.git
cd loreferry
./scripts/install.sh --build
```

Open **http://127.0.0.1:4280**. Configure a chat model and an embedding model, upload a document, then check the result against its source. The installer creates local credentials, builds the images, validates the model files and waits for service health. It preserves existing data and credentials on repeated runs. [Docker deployment](deployment.md)

## Client compatibility

| Client | Acceptance |
| --- | --- |
| Codex CLI | Passed connection, discovery, search and evidence reading. |
| Claude Code | Partial. A real model called search and the client received evidence. |
| Cherry Studio | Partial. The model called search and returned a positive and a no-evidence case. |
| WorkBuddy | Pending a supported device or approved cloud test route. |

[MCP compatibility and configuration](p9-mcp-validation.md)

## Distribution and test results

Public GHCR distribution remains pending the binary review. Installation uses the tagged source and official upstream MongoDB. See the release report for exact test results, limits and remaining license evidence. [Release validation](../release/p9-final-validation.md) · [Changelog](../../CHANGELOG.md) · [Safety and security](../../SECURITY.md)

[Product copy, screenshots and video scripts](product-demo.md)
