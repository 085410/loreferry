# P9 MCP validation

LoreFerry accepts stateless Streamable HTTP on `/mcp`. Generate a read-only token scoped to the library or documents the client needs. The bearer token is specific to the MCP connection. Configure the client model separately. A loopback endpoint is available only to processes on the same machine.

The client tests used Qwen3-4B-Instruct-2507 for routing and verification and multilingual MiniLM for embeddings. The Beta.4 hosted-model comparison used a separate HTTP and MCP protocol driver. [Client test data](../release/p9-real-model.json) · [Beta.4 hosted-model report](../release/p9-final-validation.md)

| Client | Connection | Discovery | Actual calls | Full acceptance |
| --- | --- | --- | --- | --- |
| HTTP protocol driver | Scoped Bearer valid | Three tools | Search, evidence read, no-evidence query | Passed the server checks. Invalid token returned 401; the scoped token could neither search nor open a populated outside-scope document. |
| Codex CLI | HTTP URL, token from environment | Three tools | Listed six sources, searched and read `limits-table.pdf` page 1 | Tool-level regression passed via Codex app-server. |
| Claude Code 2.1.335 | HTTP URL and environment-expanded Bearer header | Three tools | A real Qwen model selected search through the isolated Anthropic-compatible gateway. The client received evidence from `limits-table.pdf`. | Partial. The CLI received a supported passage from search. The separate model-driven evidence reader and no-evidence runs did not issue the required tool calls. |
| Cherry Studio 2.0.7 | Isolated application profile, Streamable HTTP and bearer header | Three tools | The unquantized local Qwen produced a search tool call through Cherry Studio. The displayed tool result contained supported evidence from `limits-table.pdf`, page 1. A separate natural-language irrelevant question produced `insufficient` and zero results. | Partial. The distinct evidence-reader call was not completed. |
| WorkBuddy | Pending | Pending | Pending | This Ubuntu host has no verified official desktop build. The official Linux channel lists UOS and Kylin. Cloud execution needs a trusted, reachable endpoint; the demonstration runs on host loopback. [Official downloads](https://www.workbuddy.cn/work/) · [Connector documentation](https://open.workbuddy.cn/docs/connector) |

## Claude Code configuration

Add the following to an authorized project’s `.mcp.json`. Use the actual origin, accept the project configuration when prompted, and provide `LOREFERRY_MCP_TOKEN` through your local environment or secret manager. Do not check the token into Git. Confirm the connection with `/mcp`, then ask “What are the daily and annual PM2.5 values in the handbook? Open the evidence and cite the original page.”

```json
{
  "mcpServers": {
    "loreferry": {
      "type": "http",
      "url": "http://127.0.0.1:4280/mcp",
      "headers": { "Authorization": "Bearer ${LOREFERRY_MCP_TOKEN}" }
    }
  }
}
```

The local validation used real Qwen behind a private compatibility gateway. Anthropic-hosted Claude was outside this test. [Claude Code MCP](https://code.claude.com/docs/en/mcp) · [Supported gateway setup](https://code.claude.com/docs/en/llm-gateway)

## Cherry Studio and WorkBuddy

In Cherry Studio use **Settings → MCP → Add → Import from JSON** with `type: "streamableHttp"`, the URL above and a bearer header. Enable the server, select it in the composer and use a tool-capable model. For an OpenAI-compatible provider implementing Chat Completions, set the model endpoint type to **OpenAI** and enable its **Tool** capability.

For WorkBuddy desktop, recheck with a supported workstation and an authenticated user. WorkBuddy documents a local static-token connector mode starting at version 4.23.0. It injects the stored token into the Streamable HTTP Authorization header. Cloud OAuth uses a separate flow. A local bearer token configuration does not validate cloud operation. In a cloud-run workspace, check the actual connector edition and the supported authentication mode. Route it through an approved, reachable HTTPS endpoint with an appropriately scoped token or supported connection flow. The cloud runner’s `localhost` refers to the runner.
