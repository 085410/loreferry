# P9 MCP 客户端验收

LoreFerry 在 `/mcp` 提供无状态 Streamable HTTP。为每个 Agent 单独创建只读令牌，并授权到实际需要的知识库或文档。聊天模型在客户端单独配置。回环地址只对同一台机器上的进程可达。

客户端验收使用 Qwen3-4B-Instruct-2507 做路由和证据判定，多语言 MiniLM 做 Embedding。Beta.4 商业模型对照另用 HTTP 和 MCP 协议测试工具完成。[客户端测试数据](../release/p9-real-model.json) · [Beta.4 商业模型报告](../release/p9-final-validation.md)

| 客户端 | 连接 | 工具发现 | 实际工具调用 | 完整验收 |
| --- | --- | --- | --- | --- |
| HTTP 协议测试客户端 | 作用域 Bearer 令牌通过 | 3 个 | 检索、读取原文、无关问题 | 服务端检查通过。错误令牌返回 401，作用域外已入库文档既不能被检索，也不能读取原文。 |
| Codex CLI | HTTP 地址，令牌来自环境变量 | 3 个 | 列出 6 个来源，检索并读取 `limits-table.pdf` 第 1 页 | 通过 Codex app-server 完成工具级回归。 |
| Claude Code 2.1.335 | HTTP 地址，Bearer 从环境变量展开 | 3 个 | 真实 Qwen 经隔离的 Anthropic 兼容网关触发检索，CLI 得到 `limits-table.pdf` 的证据。 | 部分通过。检索调用返回有效片段；单独的原文读取和无关问题测试未触发所需工具。 |
| Cherry Studio 2.0.7 | 隔离配置，Streamable HTTP 和 Bearer | 3 个 | 本机未量化 Qwen 通过 Cherry Studio 发起真实检索，工具响应显示 `limits-table.pdf` 第 1 页的有效证据，无关的自然语言问题返回 `insufficient` 和零条结果。 | 部分通过。未完成单独的原文读取调用。 |
| WorkBuddy | 待测 | 待测 | 待测 | 当前 Ubuntu 主机没有核实到可用的官方桌面安装包，Linux 官方页面列出统信与银河麒麟。云端需要可信且可达的 MCP 地址，演示服务仅监听宿主机回环地址。[官方下载](https://www.workbuddy.cn/work/) · [连接器文档](https://open.workbuddy.cn/docs/connector) |

## Claude Code 配置

将下列内容写到有权访问的项目的 `.mcp.json`，替换为实际地址。按客户端提示授权项目，从本机环境或密钥管理工具提供 `LOREFERRY_MCP_TOKEN`，不要把令牌提交到 Git。通过 `/mcp` 查看连接，再询问“手册里的 PM2.5 日均值和年均值是多少？读取证据并标注原始页码。”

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

本次使用私有兼容网关和真实 Qwen，Anthropic 托管 Claude 未纳入此次测试。[Claude Code MCP 文档](https://code.claude.com/docs/en/mcp) · [网关配置](https://code.claude.com/docs/en/llm-gateway)

## Cherry Studio 与 WorkBuddy

在 Cherry Studio 中选择 **设置 → MCP → 添加 → 从 JSON 导入**，使用 `type: "streamableHttp"`、上面的 MCP 地址和 Bearer 请求头。启用服务，在聊天输入区选中该服务，同时选择支持工具调用的模型。如果模型网关实现的是 Chat Completions，请将模型端点类型设为 **OpenAI** 并启用 **工具** 能力。

WorkBuddy 桌面端需要在官方支持的设备上登录后复测。官方连接器文档支持从 4.23.0 起将本机保存的静态令牌注入 Streamable HTTP 请求的 Authorization 头。云端 OAuth 有独立的接入流程，本地令牌连通不能用于证明云端兼容性。云端工作区需核对连接器版本与认证方式，通过经授权且云端可达的 HTTPS 地址接入。云端的 `localhost` 指向云端运行环境。
