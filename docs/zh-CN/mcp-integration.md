# 连接 MCP 客户端

[P9 客户端验收矩阵](p9-mcp-validation.md)记录了本轮实测客户端及完成范围。

Beta.3 检索返回新增可选字段 `evidenceStatus`。候选片段无法支撑问题时，调用可以成功并返回空 `results` 及 `insufficient` 状态。核验暂不可用时返回 `unverified`。现有工具名称和输入格式保持兼容。 [Beta.3 协议验收](beta.3-validation.md)

在“MCP 接入”创建令牌并选择知识库，将仅显示一次的密钥保存在客户端。不同客户端可使用独立令牌。扩展范围编辑器还可细分到分类及文档。端点为配置的公开来源加 `/mcp`，使用无会话 Streamable HTTP 和 Bearer 请求头。远程客户端需能访问部署地址；回环地址仅适用于部署所在主机。

本轮使用真实模型验证了原始 HTTP 协议客户端与 Codex CLI。下表的 Cherry Studio 与 SDK 1.29 数据来自上一轮。当前项目 SDK 为 1.32.2。[本轮测试结果](release-notes.md)

| 客户端 | 实测接入方式 | 结果 |
| --- | --- | --- |
| TypeScript MCP SDK 1.29.0 | Streamable HTTP，限定范围的 Bearer 令牌 | 初始化、列出三个工具、检索及读取证据通过。无效或撤销令牌被拒绝，范围外证据被拒绝或返回空结果。 |
| Codex CLI 0.167.0-alpha.3.2 | 本机 app-server，HTTP 地址，环境变量令牌 | 发现三个工具，实际调用 list_sources、search、fetch_evidence 读取索引文件，无需启动模型对话。 |
| Cherry Studio 2.0.7 | 独立 Electron 配置，streamableHttp、Authorization 请求头、回环网络 | 连接成功，显示服务版本并发现三个工具。尚未验证模型驱动的工具调用。 |
| Claude Code、WorkBuddy | 待验证 | 本环境没有完成相应客户端会话。 |

Codex 配置示例如下，实际令牌通过进程环境变量提供。

```toml
[mcp_servers.loreferry]
url = "http://127.0.0.1:4280/mcp"
bearer_token_env_var = "LOREFERRY_MCP_TOKEN"
```

Cherry Studio 使用“设置 → MCP → 添加 → 从 JSON 导入”，传输类型填写 `streamableHttp`，地址使用上述端点，请求头为 `Authorization: Bearer <TOKEN>`。网页中的连接测试会发现工具并读取授权文件目录。每个客户端使用不同令牌，停用连接时撤销令牌。

| 工具 | 返回内容 |
| --- | --- |
| list_sources | 范围内文件名、ID 和当前版本。 |
| search | 命中原文、可用章节与页码，以及签名证据 ID。 |
| fetch_evidence | 指定证据 ID 对应的当前授权原文。 |

检索前会计算账号、令牌和请求范围的交集。发布新版本后，先前的证据 ID 可能失效。外部 Agent 应将原文视作待引用资料。
