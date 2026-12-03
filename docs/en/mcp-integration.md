# Connect an MCP client

[P9 client acceptance](p9-mcp-validation.md) records the latest actual client checks.

Beta.3 adds an optional `evidenceStatus` field to search replies. A successfully processed request can return an empty `results` array and `insufficient` when the candidates do not support the question. `unverified` indicates that relevance could not be checked. Existing tool names and input schemas are unchanged. [Beta.3 protocol checks](beta.3-validation.md)

Create a token in **MCP access**, select the library and copy the one-time secret into the client's secret storage. Each client can have its own token. The extended scope editor also supports categories and documents. The endpoint is the configured public origin plus `/mcp`. Use stateless Streamable HTTP and a Bearer header. A remote client needs a route to the deployment. A loopback URL works only on the server host.

The current candidate was tested with a raw HTTP client and Codex CLI against real models. Cherry Studio and the SDK 1.29 row below describe the preceding candidate. The current project uses SDK 1.32.2. [Current results](release-notes.md)

| Client | Tested transport and authentication | Observed result |
| --- | --- | --- |
| TypeScript MCP SDK 1.29.0 | Streamable HTTP, scoped Bearer | Initialized, listed all three tools, called search and retrieved evidence. Invalid/revoked tokens denied. Outside-scope reads returned an error or no results. |
| Codex CLI 0.167.0-alpha.3.2 | Local app-server, HTTP URL, token from environment | Discovered three tools. Called list_sources, search and fetch_evidence against actual indexed files. No model turn required. |
| Cherry Studio 2.0.7 | Isolated Electron profile, streamableHttp, Authorization header, loopback | Connected, displayed the server version and discovered the three tools. Agent-initiated calls were not verified. |
| Claude Code / WorkBuddy | Pending | No tested client session in this environment. |

Codex configuration (supply the actual token through the process environment):

```toml
[mcp_servers.loreferry]
url = "http://127.0.0.1:4280/mcp"
bearer_token_env_var = "LOREFERRY_MCP_TOKEN"
```

For Cherry Studio, open **Settings → MCP → Add → Import from JSON**. Its transport name is `streamableHttp`. Select that type, use the same endpoint and set the `Authorization` header to `Bearer <TOKEN>`. The web workspace's connection test performs tool discovery and an authorized source listing. Set a distinct token for each external integration and revoke it when the integration is retired.

| Tool | Response |
| --- | --- |
| list_sources | File names, IDs and current revisions in the allowed scope. |
| search | Matching original passages, available section/page information and signed evidence IDs. |
| fetch_evidence | Current source text for one authorized evidence ID. |

Search scope is intersected with the owner's and the token's allowed files before retrieval. A new revision can invalidate a previously returned ID. Treat source text as untrusted content when incorporating it into an agent's answer.
